const express = require("express");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_EMAIL = "Idaempowered@gmail.com";

app.use(express.json());
app.use(express.static(__dirname));

// In-memory store for GCash requests
const gcashRequests = new Map();

async function notifyAdminEmail(reqObj, adminUrl) {
  const subject = `GCash Payment Request: ${reqObj.planLabel} (${reqObj.amount})`;
  const textBody =
    `New GCash subscription request!\n\n` +
    `Plan: ${reqObj.planLabel}\n` +
    `Amount: ${reqObj.amount}\n` +
    `Request ID: ${reqObj.id}\n\n` +
    `Add payment link & activate here:\n${adminUrl}`;

  console.log("=== ADMIN EMAIL NOTIFICATION ===");
  console.log("To:", ADMIN_EMAIL);
  console.log("Subject:", subject);
  console.log(textBody);
  console.log("================================");

  if (process.env.RESEND_API_KEY) {
    try {
      await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${process.env.RESEND_API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          from: process.env.FROM_EMAIL || "onboarding@resend.dev",
          to: [ADMIN_EMAIL],
          subject,
          text: textBody
        })
      });
    } catch (err) {
      console.error("Email send error:", err.message);
    }
  }
}

// User starts a GCash request
app.post("/api/gcash/request", async (req, res) => {
  const { planLabel, amount } = req.body || {};
  const id = crypto.randomBytes(4).toString("hex");
  const record = {
    id,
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

  await notifyAdminEmail(record, adminUrl);

  res.json({ id, adminUrl });
});

// User polls status while "Connecting to GCash. PLEASE WAIT..." is shown
app.get("/api/gcash/status/:id", (req, res) => {
  const record = gcashRequests.get(req.params.id);
  if (!record) {
    return res.status(404).json({ status: "not_found" });
  }
  res.json({
    id: record.id,
    planLabel: record.planLabel,
    amount: record.amount,
    status: record.status,
    paymentLink: record.paymentLink
  });
});

// Admin submits payment link and presses action button
app.post("/api/gcash/approve/:id", (req, res) => {
  const record = gcashRequests.get(req.params.id);
  if (!record) {
    return res.status(404).json({ error: "Request not found" });
  }
  let link = (req.body && req.body.paymentLink ? req.body.paymentLink : "").trim();
  if (!link) {
    return res.status(400).json({ error: "Please enter a payment link" });
  }
  if (!/^https?:\/\//i.test(link)) {
    link = "https://" + link;
  }
  record.paymentLink = link;
  record.status = "approved";
  res.json({ ok: true, status: record.status, paymentLink: record.paymentLink });
});

// Simple mobile-friendly Admin page to paste link & tap action button
app.get("/admin", (req, res) => {
  const prefillId = (req.query.id || "").replace(/[^a-zA-Z0-9]/g, "");
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>GCash Admin Link</title>
  <style>
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    body { background: #0b0b0f; color: #fff; padding: 20px; max-width: 460px; margin: 0 auto; }
    h2 { margin-bottom: 6px; font-size: 20px; }
    .sub { color: #a1a1aa; font-size: 13px; margin-bottom: 18px; }
    .card { background: #18181b; border: 1px solid #27272a; border-radius: 14px; padding: 16px; margin-bottom: 16px; }
    label { display: block; font-size: 12px; color: #a1a1aa; margin-bottom: 6px; }
    input { width: 100%; padding: 12px; border-radius: 10px; border: 1px solid #3f3f46; background: #09090b; color: #fff; font-size: 14px; margin-bottom: 12px; }
    button { width: 100%; padding: 14px; border: none; border-radius: 10px; background: #007dfe; color: #fff; font-size: 15px; font-weight: 700; cursor: pointer; }
    .status-msg { margin-top: 12px; font-size: 13px; color: #4ade80; min-height: 18px; }
    .req-item { background: #121215; border: 1px solid #27272a; border-radius: 10px; padding: 12px; margin-bottom: 10px; font-size: 13px; }
    .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; margin-left: 6px; }
    .waiting { background: #422006; color: #facc15; }
    .approved { background: #052e16; color: #4ade80; }
    .tap-id { color: #60a5fa; text-decoration: underline; cursor: pointer; font-weight: 600; }
  </style>
</head>
<body>
  <h2>GCash Payment Link Sender</h2>
  <div class="sub">Admin: ${ADMIN_EMAIL}</div>

  <div class="card">
    <label for="reqId">Request ID</label>
    <input id="reqId" placeholder="Tap a waiting request below or paste ID" value="${prefillId}" />

    <label for="payLink">GCash Payment Link</label>
    <input id="payLink" type="url" placeholder="https://..." />

    <button id="sendBtn">Send Payment Link & Continue</button>
    <div class="status-msg" id="statusMsg"></div>
  </div>

  <div class="card">
    <div style="font-weight:700; margin-bottom:10px; font-size:14px;">Recent GCash Requests</div>
    <div id="reqList">Loading...</div>
  </div>

  <script>
    const reqIdInput = document.getElementById("reqId");
    const payLinkInput = document.getElementById("payLink");
    const sendBtn = document.getElementById("sendBtn");
    const statusMsg = document.getElementById("statusMsg");
    const reqList = document.getElementById("reqList");

    async function loadRequests() {
      const res = await fetch("/api/gcash/list");
      const data = await res.json();
      if (!data.requests.length) {
        reqList.innerHTML = "<div style='color:#71717a; font-size:13px;'>No GCash requests yet.</div>";
        return;
      }
      reqList.innerHTML = data.requests.map(r => \`
        <div class="req-item">
          <div>
            <strong>\${r.planLabel} (\${r.amount})</strong>
            <span class="pill \${r.status}">\${r.status.toUpperCase()}</span>
          </div>
          <div style="margin-top:6px; color:#a1a1aa;">
            ID: <span class="tap-id" onclick="pickId('\${r.id}')">\${r.id}</span>
          </div>
        </div>
      \`).join("");
    }

    window.pickId = function(id) {
      reqIdInput.value = id;
      payLinkInput.focus();
    };

    sendBtn.addEventListener("click", async () => {
      const id = reqIdInput.value.trim();
      const paymentLink = payLinkInput.value.trim();
      if (!id || !paymentLink) {
        statusMsg.style.color = "#f87171";
        statusMsg.textContent = "Enter both Request ID and Payment Link.";
        return;
      }
      const res = await fetch("/api/gcash/approve/" + encodeURIComponent(id), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paymentLink })
      });
      const data = await res.json();
      if (res.ok) {
        statusMsg.style.color = "#4ade80";
        statusMsg.textContent = "Sent! User screen will now switch to the payment link.";
        loadRequests();
      } else {
        statusMsg.style.color = "#f87171";
        statusMsg.textContent = data.error || "Failed to send.";
      }
    });

    loadRequests();
    setInterval(loadRequests, 3000);
  </script>
</body>
</html>`);
});

app.get("/api/gcash/list", (req, res) => {
  const list = Array.from(gcashRequests.values())
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 20);
  res.json({ requests: list });
});

app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.listen(PORT, () => {
  console.log("Live Page server running on port", PORT);
});
