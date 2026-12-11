require("dotenv").config();

const fs = require("fs");
const crypto = require("crypto");
const path = require("path");
const express = require("express");
const pino = require("pino");
const qrcode = require("qrcode-terminal");
const QRCode = require("qrcode");
let currentQrDataUrl = null;
let whatsappConnected = false;
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} = require("@whiskeysockets/baileys");

const PORT = Number(process.env.PORT || 3000);
const GROUP_NAME = process.env.GROUP_NAME || "Karanlık Deniz";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "..", "data");
const AUTH_DIR = process.env.AUTH_DIR || path.join(__dirname, "..", "auth_info");
const DATA_FILE = path.join(DATA_DIR, "arkon-data.json");

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(AUTH_DIR, { recursive: true });

function loadData() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  } catch {
    return { drivers: {}, jobs: [], events: [] };
  }
}

const data = loadData();
data.drivers ||= {};
data.jobs ||= [];
data.events ||= [];
data.groups ||= [];
data.monitoredGroupJids ||= [];

function saveData() {
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}

function normalize(value = "") {
  return value
    .toLocaleLowerCase("tr-TR")
    .replaceAll("ı", "i")
    .replaceAll("İ", "i")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseJob(text) {
  const lines = text.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  const firstLine = lines[0] || "";
  const job = { raw: text, createdAt: new Date().toISOString() };

  // Kısa ilan biçimi: "DARICA - SAW 800+"
  const compact = firstLine.match(/^(.+?)\s*[-–—→>]\s*(.+?)\s+(\d[\d.,]*\s*\+?)$/i);
  if (compact) {
    job.origin = compact[1].trim();
    job.destination = compact[2].trim();
    job.price = compact[3].replace(/\s+/g, "");
    return job;
  }

  const isJob = /^(iş|is)\s*(var|:)?$|^(yeni\s+iş|yeni\s+is)$/i.test(firstLine);
  if (!isJob) return null;

  for (const line of lines.slice(1)) {
    const match = line.match(/^(çıkış|cikis|nereden|varış|varis|nereye|ücret|ucret|fiyat|iletişim|iletisim)\s*[:=-]\s*(.+)$/i);
    if (!match) continue;
    const key = normalize(match[1]);
    const value = match[2].trim();
    if (["cikis", "nereden"].includes(key)) job.origin = value;
    if (["varis", "nereye"].includes(key)) job.destination = value;
    if (["ucret", "fiyat"].includes(key)) job.price = value;
    if (["iletisim"].includes(key)) job.contact = value;
  }
  return job;
}

function isAdmin(req, res, next) {
  if (!ADMIN_PASSWORD) return res.status(503).send("ADMIN_PASSWORD ayarlanmamış.");
  const supplied = req.get("x-admin-password") || req.query.password || "";
  if (supplied !== ADMIN_PASSWORD) return res.status(401).send("Yetkisiz erişim.");
  next();
}

const app = express();
app.use(express.json());

app.get("/", (req, res) => {
  res.type("html").send(`<!doctype html>
<html lang="tr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ARKON Yönetim</title>
<style>
body{font:16px Arial,sans-serif;max-width:1000px;margin:30px auto;padding:0 16px;background:#10141c;color:#f2f4f8}
h1{color:#8db5ff}input{padding:12px;width:min(90%,360px);border-radius:8px;border:0}
button{padding:12px 16px;border:0;border-radius:8px;background:#356bd6;color:white}
pre{white-space:pre-wrap;background:#1c2431;padding:16px;border-radius:10px;overflow:auto}
</style>
<h1>ARKON Yönetim Paneli</h1>
<p>Yönetici şifresini girerek botun bulunduğu grupları görüntüle ve taranacak grupları seç.</p>
<input id="pw" type="password" placeholder="Yönetici şifresi"> <button onclick="loadData()">Grupları getir</button>
<p><button onclick="loadQr()">WhatsApp QR kodunu göster</button></p><div id="qrbox"></div>
<p><b>Hedef grup:</b> <select id="targetGroup"><option value="">Önce grupları getir</option></select></p>
<div id="groups"></div><p><button onclick="saveGroups()">Hedefi ve kaynak grupları kaydet</button></p><pre id="out">Henüz grup listesi yüklenmedi.</pre>
<script>
let currentData=null;
async function loadQr(){\n const r=await fetch("/api/qr",{headers:{"x-admin-password":document.getElementById("pw").value}});\n if(!r.ok){document.getElementById("out").textContent=await r.text();return;}\n const d=await r.json(); const box=document.getElementById("qrbox");\n box.innerHTML=d.connected?"<p>WhatsApp zaten bağlı.</p>":(d.qr?'<img alt="WhatsApp QR kodu" style="width:280px;max-width:100%;background:white;padding:10px;border-radius:8px" src="'+d.qr+'"><p>WhatsApp > Bağlı cihazlar > Cihaz bağla bölümünden okut.</p>':"<p>QR henüz hazır değil. Birkaç saniye sonra tekrar dene.</p>");\n}\nasync function loadData(){
 const r=await fetch('/api/data',{headers:{'x-admin-password':document.getElementById('pw').value}});
 if(!r.ok){document.getElementById('out').textContent=await r.text();return;}
 currentData=await r.json();
 const targetSelect=document.getElementById('targetGroup'); targetSelect.innerHTML='';
 const groups=currentData.groups||[];
 const inferred=(groups.find(g=>g.id===currentData.groupJid)||groups.find(g=>g.subject==='Karanlık Deniz'))?.id||'';
 groups.forEach(g=>{const option=document.createElement('option');option.value=g.id;option.textContent=g.subject;targetSelect.append(option);});
 targetSelect.value=inferred;
 const root=document.getElementById('groups'); root.innerHTML='';
 groups.filter(g=>g.id!==targetSelect.value).forEach(g=>{
  const label=document.createElement('label'); label.style.display='block'; label.style.padding='8px';
  const cb=document.createElement('input'); cb.type='checkbox'; cb.value=g.id; cb.checked=(currentData.monitoredGroupJids||[]).includes(g.id);
  label.append(cb,document.createTextNode(' '+g.subject)); root.append(label);
 });
 targetSelect.onchange=()=>{root.innerHTML='';groups.filter(g=>g.id!==targetSelect.value).forEach(g=>{const label=document.createElement('label');label.style.display='block';label.style.padding='8px';const cb=document.createElement('input');cb.type='checkbox';cb.value=g.id;cb.checked=(currentData.monitoredGroupJids||[]).includes(g.id);label.append(cb,document.createTextNode(' '+g.subject));root.append(label);});};
 document.getElementById('out').textContent='Botun bulunduğu grup sayısı: '+groups.length+' | Seçili kaynak grup: '+(currentData.monitoredGroupJids||[]).length;
}
async function saveGroups(){
 const groupJids=[...document.querySelectorAll('#groups input:checked')].map(x=>x.value);
 const targetGroupJid=document.getElementById('targetGroup').value;
 const r=await fetch('/api/monitored-groups',{method:'POST',headers:{'content-type':'application/json','x-admin-password':document.getElementById('pw').value},body:JSON.stringify({groupJids,targetGroupJid})});
 document.getElementById('out').textContent=await r.text(); if(r.ok) loadData();
}
</script></html>`);
});

app.get("/health", (req, res) => res.json({ ok: true, bot: "ARKON" }));
app.get("/api/data", isAdmin, (req, res) => res.json(data));
app.get("/api/qr", isAdmin, (req, res) => res.json({ qr: currentQrDataUrl, connected: whatsappConnected }));
app.post("/api/monitored-groups", isAdmin, (req, res) => {
  const selected = Array.isArray(req.body?.groupJids) ? req.body.groupJids : [];
  const valid = new Set(data.groups.map(group => group.id));
  const targetGroupJid = req.body?.targetGroupJid;
  if (targetGroupJid && valid.has(targetGroupJid)) {
    data.groupJid = targetGroupJid;
    data.groupSubject = data.groups.find(group => group.id === targetGroupJid)?.subject || GROUP_NAME;
  }
  data.monitoredGroupJids = [...new Set(selected.filter(id => valid.has(id) && id !== data.groupJid))];
  saveData();
  res.json({ ok: true, groupSubject: data.groupSubject || null, monitoredGroupJids: data.monitoredGroupJids });
});

app.listen(PORT, () => console.log("ARKON panel listening on", PORT));

async function startWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  let version;
  try {
    ({ version } = await fetchLatestBaileysVersion());
  } catch {
    version = undefined;
  }

  const sock = makeWASocket({
    auth: state,
    version,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    browser: ["ARKON", "Chrome", "1.0.0"],
    markOnlineOnConnect: false,
    syncFullHistory: false
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async update => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      currentQrDataUrl = await QRCode.toDataURL(qr);
      whatsappConnected = false;
      console.log("\nARKON WhatsApp QR kodu (bot numarasıyla okut):");
      qrcode.generate(qr, { small: true });
    }
    if (connection === "open") {
      whatsappConnected = true;
      currentQrDataUrl = null;
      console.log("ARKON WhatsApp bağlantısı kuruldu.");
      const groups = await sock.groupFetchAllParticipating();
      data.groups = Object.values(groups).map(g => ({ id: g.id, subject: g.subject || "İsimsiz grup" }));
      const target = Object.values(groups).find(g => normalize(g.subject) === normalize(GROUP_NAME));
      if (target) {
        data.groupJid = target.id;
        data.groupSubject = target.subject;
        saveData();
        console.log("Hedef grup bulundu:", target.subject);
      } else {
        console.log("Hedef grup bulunamadı. Bot numarasını gruba ekle:", GROUP_NAME);
      }
    }
    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = code !== DisconnectReason.loggedOut;
      console.log("WhatsApp bağlantısı kapandı. Yeniden bağlanma:", shouldReconnect);
      if (shouldReconnect) setTimeout(startWhatsApp, 5000);
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    for (const message of messages) {
      if (!message.message || message.key.fromMe) continue;
      const jid = message.key.remoteJid;
      const isGroup = Boolean(jid && jid.endsWith("@g.us"));
      const isPrivate = Boolean(jid && jid.endsWith("@s.whatsapp.net"));
      if (!isGroup && !isPrivate) continue;
      if (isGroup && (!data.groupJid || (jid !== data.groupJid && !data.monitoredGroupJids.includes(jid)))) continue;

      const text = message.message.conversation ||
        message.message.extendedTextMessage?.text ||
        message.message.imageMessage?.caption || "";
      if (!text.trim()) continue;

      const sender = isGroup ? (message.key.participant || jid) : jid;
      const senderName = message.pushName || sender.split("@")[0];
      const phone = sender.split("@")[0];
      const body = text.trim();
      const normalized = normalize(body);
      const now = new Date().toISOString();

      // Drivers manage availability by messaging ARKON privately.
      if (isPrivate) {
        const availability = body.match(/^(.+?)\s+(boş|bos)$/i);
        if (availability) {
          const district = availability[1].trim();
          data.drivers[phone] = {
            phone, name: senderName, district,
            districtKey: normalize(district),
            status: "BOŞ",
            updatedAt: now
          };
          data.events.unshift({ at: now, type: "BOŞ", phone, name: senderName, district });
          saveData();
          await sock.sendMessage(jid, { text: `ARKON: ${senderName}, ${district} için müsait olarak kaydedildin. Dolu olduğunda sadece DOLU yaz.` });
          continue;
        }

        if (/^dolu$/i.test(normalized)) {
          if (data.drivers[phone]) {
            data.drivers[phone].status = "DOLU";
            data.drivers[phone].updatedAt = now;
          }
          data.events.unshift({ at: now, type: "DOLU", phone, name: senderName });
          saveData();
          await sock.sendMessage(jid, { text: `ARKON: ${senderName}, dolu olarak işaretlendin.` });
          continue;
        }

        await sock.sendMessage(jid, { text: "ARKON: Müsait olmak için ilçe adı + BOŞ yaz. Örnek: Beylikdüzü BOŞ. Dolu olduğunda DOLU yaz." });
        continue;
      }

      // Process job posts only in the target group or explicitly selected source groups.
      const job = parseJob(body);
      if (job) {
        const sourceGroup = data.groups.find(group => group.id === jid);
        if (jid !== data.groupJid) {
          const fingerprint = crypto.createHash("sha256").update(normalize(body)).digest("hex");
          if (data.jobs.some(existing => existing.fingerprint === fingerprint)) continue;
          job.id = Date.now().toString();
          job.fingerprint = fingerprint;
          job.groupJid = jid;
          job.sourceGroup = sourceGroup?.subject || "Kaynak grup";
          data.jobs.unshift(job);
          saveData();
          const forwarded = "📥 ARKON İŞ AKTARIMI\nKaynak grup: " + job.sourceGroup + "\n\n" + body;
          await sock.sendMessage(data.groupJid, { text: forwarded });
          continue;
        }
        job.id = Date.now().toString();
        job.groupJid = jid;
        data.jobs.unshift(job);
        const originKey = normalize(job.origin || "");
        const matches = Object.values(data.drivers).filter(driver =>
          driver.status === "BOŞ" &&
          (!originKey || driver.districtKey === originKey || originKey.includes(driver.districtKey) || driver.districtKey.includes(originKey))
        );
        saveData();

        if (matches.length) {
          const mentions = matches.map(d => d.phone + "@s.whatsapp.net");
          const tags = matches.map(d => "@" + d.phone).join(" ");
          await sock.sendMessage(jid, {
            text: `ARKON eşleşme: ${tags}\nÇıkış: ${job.origin || "Belirtilmedi"}\nVarış: ${job.destination || "Belirtilmedi"}\nÜcret: ${job.price || "Belirtilmedi"}`,
            mentions
          });
        } else {
          await sock.sendMessage(jid, { text: "ARKON: İş kaydedildi. Uygun BOŞ sürücü bulunamadı." });
        }
      }
    }
  });
}

startWhatsApp().catch(error => {
  console.error("ARKON başlatılamadı:", error);
  process.exitCode = 1;
});
