const express = require("express");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_EMAIL = "Idaempowered@gmail.com";

app.use(express.json());
app.use(express.static(__dirname));

const gcashRequests = new Map();
const bannedUsers = new Set();
// Map of lowercase username -> array of private messages between that user and Admin
const userConversations = new Map();
const sseClients = new Set();

function normalizeUser(name) {
  return String(name || "").trim().slice(0, 20);
}

function getConversation(username) {
  const key = normalizeUser(username).toLowerCase();
  if (!key) return [];
  if (!userConversations.has(key)) {
    userConversations.set(key, []);
  }
  return userConversations.get(key);
}

function sendToUserAndAdmins(targetKey, eventName, payload) {
  const chunk = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of sseClients) {
    if (client.isAdmin || client.userKey === targetKey) {
      client.res.write(chunk);
    }
  }
}

async function sendAdminEmail(subject, textBody) {
  console.log("=== ADMIN EMAIL ===");
  console.log("To:", ADMIN_EMAIL);
  console.log("Subject:", subject);
  console.log(textBody);
  console.log("===================");

  if (!process.env.RESEND_API_KEY) return;

  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${process.env.RESEND_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: process.env.FROM_EMAIL || "livepage@moogold.org",
        to: [ADMIN_EMAIL],
        subject,
        text: textBody
      })
    });
    if (!response.ok) {
      const errText = await response.text();
      console.error("Resend API error:", errText);
    }
  } catch (err) {
    console.error("Resend fetch error:", err.message);
  }
}

// GCash request -> emails admin + returns request ID
app.post("/api/gcash/request", async (req, res) => {
  const { planLabel, amount, username } = req.body || {};
  const id = crypto.randomBytes(4).toString("hex");
  const record = {
    id,
    username: normalizeUser(username) || "Guest",
    planLabel: planLabel || "1 Month",
    amount: amount || "$9",
    status: "waiting",
    paymentLink: "",
    createdAt: Date.now()
  };
  gcashRequests.set(id, record);

  const host = req.get("host");
  const protocol = req.headers["x-forwarded-proto"] || req.protocol || "https";
  const adminUrl = `${protocol}://${host}/admin?id=${id}`;

  await sendAdminEmail(
    `GCash Request: ${record.planLabel} (${record.amount})`,
    `New GCash subscription request\n\n` +
      `User: ${record.username}\n` +
      `Plan: ${record.planLabel}\n` +
      `Amount: ${record.amount}\n` +
      `Request ID: ${record.id}\n\n` +
      `Paste payment link & activate:\n${adminUrl}`
  );

  res.json({ id, adminUrl });
});

app.get("/api/gcash/status/:id", (req, res) => {
  const record = gcashRequests.get(req.params.id);
  if (!record) return res.status(404).json({ status: "not_found" });
  res.json({
    id: record.id,
    planLabel: record.planLabel,
    amount: record.amount,
    status: record.status,
    paymentLink: record.paymentLink
  });
});

app.post("/api/gcash/approve/:id", (req, res) => {
  const record = gcashRequests.get(req.params.id);
  if (!record) return res.status(404).json({ error: "Request not found" });

  let link = (req.body && req.body.paymentLink ? req.body.paymentLink : "").trim();
  if (!link) return res.status(400).json({ error: "Please enter a payment link" });
  if (!/^https?:\/\//i.test(link)) link = "https://" + link;

  record.paymentLink = link;
  record.status = "approved";
  res.json({ ok: true, status: record.status, paymentLink: record.paymentLink });
});

app.get("/api/gcash/list", (req, res) => {
  const list = Array.from(gcashRequests.values())
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 20);
  res.json({ requests: list });
});

// Card & Crypto payment notifications -> emails admin
app.post("/api/payment/notify", async (req, res) => {
  const { method, planLabel, amount, network, address, username, cardLast4 } = req.body || {};
  const safeMethod = String(method || "Payment").toUpperCase();
  const safeUser = normalizeUser(username) || "Guest";
  const safePlan = planLabel || "1 Month";
  const safeAmount = amount || "$9";

  let details = `Method: ${safeMethod}\nUser: ${safeUser}\nPlan: ${safePlan}\nAmount: ${safeAmount}`;
  if (network) details += `\nNetwork: ${network}`;
  if (address) details += `\nAddress: ${address}`;
  if (cardLast4) details += `\nCard Ending: ${cardLast4}`;

  await sendAdminEmail(
    `${safeMethod} Subscription Alert: ${safePlan} (${safeAmount})`,
    `New ${safeMethod} checkout activity\n\n${details}`
  );

  res.json({ ok: true });
});

// Real-time private chat stream (each user only gets their own thread with Admin)
app.get("/api/chat/stream", (req, res) => {
  const isAdmin = req.query.admin === "1";
  const rawUser = normalizeUser(req.query.username);
  const userKey = rawUser.toLowerCase();

  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive"
  });
  res.flushHeaders();

  if (isAdmin) {
    const conversationsObj = {};
    for (const [k, msgs] of userConversations.entries()) {
      conversationsObj[k] = msgs;
    }
    res.write(
      `event: admin_init\ndata: ${JSON.stringify({
        conversations: conversationsObj,
        bannedList: Array.from(bannedUsers)
      })}\n\n`
    );
  } else {
    const messages = userKey ? getConversation(rawUser).slice(-50) : [];
    const banned = userKey ? bannedUsers.has(userKey) : false;
    res.write(`event: init\ndata: ${JSON.stringify({ messages, banned })}\n\n`);
  }

  const client = { res, userKey, isAdmin };
  sseClients.add(client);

  const heartbeat = setInterval(() => {
    res.write(": ping\n\n");
  }, 20000);

  req.on("close", () => {
    clearInterval(heartbeat);
    sseClients.delete(client);
  });
});

// User sends private message to Admin, OR Admin replies to a specific user
app.post("/api/chat/send", (req, res) => {
  const text = String((req.body && req.body.text) || "").trim();
  const isAdmin = Boolean(req.body && req.body.isAdmin);

  if (!text) {
    return res.status(400).json({ error: "Message is required." });
  }

  if (isAdmin) {
    const targetUser = normalizeUser(req.body && req.body.targetUser);
    const targetKey = targetUser.toLowerCase();
    if (!targetKey) {
      return res.status(400).json({ error: "Select a user to reply to." });
    }

    const msg = {
      id: crypto.randomBytes(4).toString("hex"),
      username: "Admin",
      targetUser,
      avatar: "",
      text: text.slice(0, 500),
      isAdmin: true,
      time: Date.now()
    };

    const convo = getConversation(targetUser);
    convo.push(msg);
    if (convo.length > 100) convo.shift();

    sendToUserAndAdmins(targetKey, "message", { userKey: targetKey, message: msg });
    return res.json({ ok: true, message: msg });
  }

  const username = normalizeUser(req.body && req.body.username);
  const userKey = username.toLowerCase();
  const avatar = String((req.body && req.body.avatar) || "");

  if (!username) {
    return res.status(400).json({ error: "Username is required." });
  }

  if (bannedUsers.has(userKey)) {
    return res.status(403).json({ error: "Your account has been banned from chat.", banned: true });
  }

  const msg = {
    id: crypto.randomBytes(4).toString("hex"),
    username,
    targetUser: username,
    avatar: avatar.slice(0, 250000),
    text: text.slice(0, 500),
    isAdmin: false,
    time: Date.now()
  };

  const convo = getConversation(username);
  convo.push(msg);
  if (convo.length > 100) convo.shift();

  sendToUserAndAdmins(userKey, "message", { userKey, message: msg });
  res.json({ ok: true, message: msg });
});

// Admin ban / unban endpoints
app.post("/api/admin/ban", (req, res) => {
  const target = normalizeUser(req.body && req.body.username).toLowerCase();
  if (!target) return res.status(400).json({ error: "Username required" });

  bannedUsers.add(target);
  sendToUserAndAdmins(target, "banned", { banned: true, username: target });
  res.json({ ok: true, bannedList: Array.from(bannedUsers) });
});

app.post("/api/admin/unban", (req, res) => {
  const target = normalizeUser(req.body && req.body.username).toLowerCase();
  if (!target) return res.status(400).json({ error: "Username required" });

  bannedUsers.delete(target);
  sendToUserAndAdmins(target, "banned", { banned: false, username: target });
  res.json({ ok: true, bannedList: Array.from(bannedUsers) });
});

app.get("/api/admin/state", (req, res) => {
  const knownUsers = Array.from(
    new Set(
      Array.from(userConversations.keys()).concat(Array.from(bannedUsers))
    )
  );
  res.json({
    bannedList: Array.from(bannedUsers),
    knownUsers
  });
});

// Admin Control Panel (/admin)
app.get("/admin", (req, res) => {
  const prefillId = (req.query.id || "").replace(/[^a-zA-Z0-9]/g, "");
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Live Page Admin</title>
  <style>
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    body { background: #0b0b0f; color: #fff; padding: 18px; max-width: 480px; margin: 0 auto; }
    h2 { margin-bottom: 4px; font-size: 20px; }
    .sub { color: #a1a1aa; font-size: 12px; margin-bottom: 16px; }
    .card { background: #18181b; border: 1px solid #27272a; border-radius: 14px; padding: 14px; margin-bottom: 14px; }
    .card-title { font-size: 14px; font-weight: 700; margin-bottom: 10px; }
    label { display: block; font-size: 12px; color: #a1a1aa; margin-bottom: 5px; }
    input { width: 100%; padding: 11px; border-radius: 10px; border: 1px solid #3f3f46; background: #09090b; color: #fff; font-size: 14px; margin-bottom: 10px; }
    button { padding: 10px 13px; border: none; border-radius: 10px; color: #fff; font-size: 13px; font-weight: 700; cursor: pointer; }
    .btn-blue { width: 100%; background: #007dfe; }
    .btn-red { background: #e11d48; }
    .btn-green { background: #16a34a; }
    .status-msg { margin-top: 8px; font-size: 12px; color: #4ade80; min-height: 16px; }
    .req-item { background: #121215; border: 1px solid #27272a; border-radius: 10px; padding: 10px; margin-bottom: 8px; font-size: 12px; }
    .pill { display: inline-block; padding: 2px 7px; border-radius: 999px; font-size: 10px; font-weight: 700; margin-left: 6px; }
    .waiting { background: #422006; color: #facc15; }
    .approved { background: #052e16; color: #4ade80; }
    .tap-id { color: #60a5fa; text-decoration: underline; cursor: pointer; font-weight: 700; }
    .user-tabs { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
    .user-tab { background: #27272a; border: 1px solid #3f3f46; padding: 6px 10px; border-radius: 8px; font-size: 12px; }
    .user-tab.active { background: #0284c7; border-color: #38bdf8; }
    .chat-box { max-height: 220px; overflow-y: auto; background: #121215; border: 1px solid #27272a; border-radius: 10px; padding: 10px; margin-bottom: 10px; font-size: 13px; }
    .chat-row { margin-bottom: 8px; line-height: 1.35; }
    .user-chip { display: flex; justify-content: space-between; align-items: center; background: #121215; border: 1px solid #27272a; border-radius: 10px; padding: 8px 10px; margin-bottom: 8px; font-size: 13px; }
  </style>
</head>
<body>
  <h2>Admin Control Panel</h2>
  <div class="sub">Alerts sent to: ${ADMIN_EMAIL}</div>

  <div class="card">
    <div class="card-title">1. GCash Payment Link</div>
    <label for="reqId">Request ID</label>
    <input id="reqId" placeholder="Tap a request ID below" value="${prefillId}" />
    <label for="payLink">GCash Payment Link</label>
    <input id="payLink" type="url" placeholder="https://..." />
    <button class="btn-blue" id="sendLinkBtn">Send Payment Link & Continue</button>
    <div class="status-msg" id="linkStatus"></div>
    <div id="reqList" style="margin-top:10px;"></div>
  </div>

  <div class="card">
    <div class="card-title">2. Private User Chats (1-on-1 with Admin)</div>
    <div class="user-tabs" id="userTabs"></div>
    <div class="chat-box" id="adminChatBox">Select a user who sent a message.</div>
    <form id="adminChatForm" style="display:flex; gap:8px;">
      <input id="adminChatInput" style="margin-bottom:0; flex:1;" placeholder="Reply privately to selected user..." autocomplete="off" />
      <button type="submit" class="btn-blue" style="width:auto;">Reply</button>
    </form>
  </div>

  <div class="card">
    <div class="card-title">3. Ban / Unban Chat Accounts</div>
    <div style="display:flex; gap:8px; margin-bottom:10px;">
      <input id="banUsernameInput" style="margin-bottom:0; flex:1;" placeholder="Username to ban..." />
      <button type="button" class="btn-red" id="banManualBtn">Ban</button>
    </div>
    <div id="userModList"></div>
  </div>

  <script>
    const reqIdInput = document.getElementById("reqId");
    const payLinkInput = document.getElementById("payLink");
    const sendLinkBtn = document.getElementById("sendLinkBtn");
    const linkStatus = document.getElementById("linkStatus");
    const reqList = document.getElementById("reqList");
    const userTabs = document.getElementById("userTabs");
    const adminChatBox = document.getElementById("adminChatBox");
    const adminChatForm = document.getElementById("adminChatForm");
    const adminChatInput = document.getElementById("adminChatInput");
    const banUsernameInput = document.getElementById("banUsernameInput");
    const banManualBtn = document.getElementById("banManualBtn");
    const userModList = document.getElementById("userModList");

    let conversations = {};
    let selectedUserKey = "";

    window.pickId = function(id) {
      reqIdInput.value = id;
      payLinkInput.focus();
    };

    window.selectChatUser = function(key) {
      selectedUserKey = key;
      renderUserTabs();
      renderSelectedConversation();
    };

    function renderUserTabs() {
      const keys = Object.keys(conversations);
      if (!keys.length) {
        userTabs.innerHTML = "<div style='color:#71717a; font-size:12px;'>No private user chats yet.</div>";
        return;
      }
      if (!selectedUserKey || !conversations[selectedUserKey]) {
        selectedUserKey = keys[0];
      }
      userTabs.innerHTML = keys.map(k => {
        const displayName = (conversations[k][0] && conversations[k][0].username) || k;
        const activeClass = k === selectedUserKey ? "user-tab active" : "user-tab";
        return \`<button type="button" class="\${activeClass}" onclick="selectChatUser('\${k.replace(/'/g, '')}')">\${displayName}</button>\`;
      }).join("");
    }

    function renderSelectedConversation() {
      const msgs = conversations[selectedUserKey] || [];
      if (!msgs.length) {
        adminChatBox.innerHTML = "<div style='color:#71717a;'>No messages in this thread.</div>";
        return;
      }
      adminChatBox.innerHTML = msgs.map(m => \`
        <div class="chat-row">
          <strong style="color:\${m.isAdmin ? '#38bdf8' : '#f43f5e'};">\${m.isAdmin ? 'Admin' : m.username}:</strong>
          <span>\${m.text}</span>
        </div>
      \`).join("");
      adminChatBox.scrollTop = adminChatBox.scrollHeight;
    }

    async function loadGcash() {
      const res = await fetch("/api/gcash/list");
      const data = await res.json();
      if (!data.requests.length) {
        reqList.innerHTML = "<div style='color:#71717a; font-size:12px;'>No GCash requests yet.</div>";
        return;
      }
      reqList.innerHTML = data.requests.map(r => \`
        <div class="req-item">
          <strong>\${r.planLabel} (\${r.amount})</strong> — \${r.username}
          <span class="pill \${r.status}">\${r.status.toUpperCase()}</span>
          <div style="margin-top:4px; color:#a1a1aa;">
            ID: <span class="tap-id" onclick="pickId('\${r.id}')">\${r.id}</span>
          </div>
        </div>
      \`).join("");
    }

    sendLinkBtn.addEventListener("click", async () => {
      const id = reqIdInput.value.trim();
      const paymentLink = payLinkInput.value.trim();
      if (!id || !paymentLink) {
        linkStatus.style.color = "#f87171";
        linkStatus.textContent = "Enter Request ID and payment link.";
        return;
      }
      const res = await fetch("/api/gcash/approve/" + encodeURIComponent(id), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paymentLink })
      });
      const data = await res.json();
      if (res.ok) {
        linkStatus.style.color = "#4ade80";
        linkStatus.textContent = "Payment link sent!";
        loadGcash();
      } else {
        linkStatus.style.color = "#f87171";
        linkStatus.textContent = data.error || "Error sending link.";
      }
    });

    adminChatForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const text = adminChatInput.value.trim();
      if (!text || !selectedUserKey) return;
      await fetch("/api/chat/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetUser: selectedUserKey, text, isAdmin: true })
      });
      adminChatInput.value = "";
    });

    window.setBanStatus = async function(username, shouldBan) {
      const clean = String(username || "").trim();
      if (!clean) return;
      await fetch(shouldBan ? "/api/admin/ban" : "/api/admin/unban", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: clean })
      });
      loadModeration();
    };

    banManualBtn.addEventListener("click", () => {
      const name = banUsernameInput.value.trim();
      if (!name) return;
      setBanStatus(name, true);
      banUsernameInput.value = "";
    });

    async function loadModeration() {
      const res = await fetch("/api/admin/state");
      const data = await res.json();
      const bannedSet = new Set((data.bannedList || []).map(u => u.toLowerCase()));
      const users = Array.from(new Set([...(data.knownUsers || []), ...Object.keys(conversations)]));
      if (!users.length) {
        userModList.innerHTML = "<div style='color:#71717a; font-size:12px;'>No chat users yet.</div>";
        return;
      }
      userModList.innerHTML = users.map(u => {
        const isBanned = bannedSet.has(u.toLowerCase());
        return \`
          <div class="user-chip">
            <span><strong>\${u}</strong> \${isBanned ? '<span style="color:#f87171; font-size:11px;">(BANNED)</span>' : ''}</span>
            <button type="button" class="\${isBanned ? 'btn-green' : 'btn-red'}" onclick="setBanStatus('\${u.replace(/'/g, '')}', \${!isBanned})">
              \${isBanned ? 'Unban' : 'Ban'}
            </button>
          </div>
        \`;
      }).join("");
    }

    const evtSource = new EventSource("/api/chat/stream?admin=1");
    evtSource.addEventListener("admin_init", (e) => {
      const d = JSON.parse(e.data);
      conversations = d.conversations || {};
      renderUserTabs();
      renderSelectedConversation();
      loadModeration();
    });
    evtSource.addEventListener("message", (e) => {
      const payload = JSON.parse(e.data);
      const k = payload.userKey;
      if (!conversations[k]) conversations[k] = [];
      conversations[k].push(payload.message);
      if (!selectedUserKey) selectedUserKey = k;
      renderUserTabs();
      if (k === selectedUserKey) {
        renderSelectedConversation();
      }
      loadModeration();
    });

    loadGcash();
    loadModeration();
    setInterval(loadGcash, 3000);
  </script>
</body>
</html>`);
});

app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.listen(PORT, () => {
  console.log("Live Page server running on port", PORT);
});
