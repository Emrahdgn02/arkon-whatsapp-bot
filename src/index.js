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
const ADMIN_SESSION_TOKEN = ADMIN_PASSWORD ? crypto.createHmac("sha256", ADMIN_PASSWORD).update("ARKON-admin-session-v2").digest("hex") : "";
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "..", "data");
// Keep the previous WhatsApp credentials untouched; the new socket gets an isolated,
// persistent auth directory so a damaged Signal session cannot poison future reconnects.
const LEGACY_AUTH_DIR = process.env.AUTH_DIR || path.join(__dirname, "..", "auth_info");
const AUTH_DIR = path.join(DATA_DIR, "whatsapp-auth-v3");
const DATA_FILE = path.join(DATA_DIR, "arkon-data.json");

// Baileys bazen mesaj teslim/şifreleme tekrarlarında yakalanmamış Promise hatası üretebilir.
// Bu hata yönetim panelinin Node sürecini kapatmasın; bağlantı olayları ayrıca yönetilir.
process.on("unhandledRejection", error => {
  console.error("ARKON yakalanmamış asenkron hata:", error?.stack || error?.message || error);
});

fs.mkdirSync(DATA_DIR, { recursive: true });
if (path.resolve(LEGACY_AUTH_DIR) !== path.resolve(AUTH_DIR) && fs.existsSync(LEGACY_AUTH_DIR)) {
  const backupDir = path.join(DATA_DIR, "whatsapp-auth-backup-before-v2");
  if (!fs.existsSync(backupDir)) {
    fs.cpSync(LEGACY_AUTH_DIR, backupDir, { recursive: true });
    console.log("Önceki WhatsApp oturumu yedeklendi; eski dosyalar korunuyor.");
  }
}
fs.mkdirSync(AUTH_DIR, { recursive: true });
console.log("WhatsApp oturum dizini:", AUTH_DIR, "(önceki oturum dosyaları korunuyor)");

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
data.leadRequests ||= [];
data.groups ||= [];
data.monitoredGroupJids ||= [];
data.unregisteredNotices ||= [];

function saveData() {
  const tempFile = DATA_FILE + ".tmp";
  fs.writeFileSync(tempFile, JSON.stringify(data, null, 2));
  fs.renameSync(tempFile, DATA_FILE);
}

function normalize(value = "") {
  // WhatsApp grup adlarında kullanılan matematiksel kalın harfleri ASCII'ye çevir.
  const plain = Array.from(String(value)).map(char => {
    const cp = char.codePointAt(0);
    if (cp >= 0x1D400 && cp <= 0x1D419) return String.fromCharCode(cp - 0x1D400 + 65);
    if (cp >= 0x1D41A && cp <= 0x1D433) return String.fromCharCode(cp - 0x1D41A + 97);
    return char;
  }).join("");
  return plain
    .toLocaleLowerCase("tr-TR")
    .replaceAll("ı", "i")
    .replaceAll("İ", "i")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractMessageText(message) {
  let content = message?.message || {};
  // WhatsApp may wrap ordinary text/captions in ephemeral, view-once or edited containers.
  for (let i = 0; i < 6; i++) {
    const wrapped = content.ephemeralMessage?.message ||
      content.viewOnceMessage?.message ||
      content.viewOnceMessageV2?.message ||
      content.viewOnceMessageV2Extension?.message ||
      content.documentWithCaptionMessage?.message ||
      content.editedMessage?.message;
    if (!wrapped) break;
    content = wrapped;
  }
  return content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentMessage?.caption ||
    content.buttonsResponseMessage?.selectedDisplayText ||
    content.listResponseMessage?.title ||
    content.templateButtonReplyMessage?.selectedDisplayText ||
    "";
}

function sanitizeForwardedJob(text) {
  return String(text || "").split(/\r?\n/).filter(line => {
    const normalizedLine = normalize(line);
    if (/^(iletisim|telefon|tel|whatsapp|numara)(\s|$)/.test(normalizedLine)) return false;
    if (/(?:https?:\/\/|www\.|wa\.me\/|chat\.whatsapp\.com)/i.test(line)) return false;
    return true;
  }).map(line => line.replace(/\b(?:\+?90[\s().-]*)?0?5\d{2}[\s().-]*\d{3}[\s().-]*\d{2}[\s().-]*\d{2}\b/g, "[iletişim bilgisi kaldırıldı]")).join("\n").trim();
}

function jobFingerprintText(text) {
  return String(text || "").split(/\r?\n/).filter(line => {
    const n = normalize(line);
    if (!n) return false;
    if (/(https?:\/\/|www\.|wa\.me\/|chat\.whatsapp\.com)/i.test(line)) return false;
    if (/\b(isi atan|is grubu|kaynak grup|arama yok|mesaj at|donus yoksa)\b/.test(n)) return false;
    if (/\b(iletisim|telefon|tel|whatsapp|numara)\b/.test(n)) return false;
    if (/(?:\+?90[\s().-]*)?0?5\d{2}[\s().-]*\d{3}[\s().-]*\d{2}[\s().-]*\d{2}/.test(line)) return false;
    return true;
  }).join(" ").replace(/\s+/g, " ").trim();
}

function createJobFingerprint(text) {
  return crypto.createHash("sha256").update(normalize(jobFingerprintText(text))).digest("hex");
}

function parseJob(text) {
  const lines = String(text || "").split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  const firstLine = lines[0] || "";
  const job = { raw: text, createdAt: new Date().toISOString() };
  const compact = firstLine.match(/^(.+?)\s*[-–—→>\/]+\s*(.+?)\s+(\d[\d.,]*\s*\+*)$/i);
  if (compact) {
    job.origin = compact[1].trim(); job.destination = compact[2].trim(); job.price = compact[3].replace(/\s+/g, "");
  } else {
    const fareLine = firstLine.replace(/[👉➡️→]/gu, " ").replace(/\s+/g, " ").trim().match(/^(.+?)\s+(\d[\d.,]*(?:\s*\+\s*\d[\d.,]*)*\s*\+*)$/u);
    if (fareLine) {
      const parts = fareLine[1].replace(/\s*\/\s*/g, " ").trim().split(/\s+/);
      if (parts.length >= 2) { job.origin = parts[0]; job.destination = parts.slice(1).join(" "); job.price = fareLine[2].replace(/\s+/g, ""); }
    }
    if (!job.origin && lines.length >= 3 && /^\d[\d.,]*(?:\s*\+\s*\d[\d.,]*)*\s*\+*$/.test(lines[lines.length - 1])) {
      job.origin = lines[0]; job.destination = lines[1]; job.price = lines[lines.length - 1].replace(/\s+/g, "");
    }
    if (!job.origin) {
      const firstKey = normalize(firstLine);
      if (!["is", "is var", "yeni is"].includes(firstKey)) return null;
      for (const line of lines.slice(1)) {
        const match = line.match(/^([^:=-]+)\s*[:=-]\s*(.+)$/);
        if (!match) continue;
        const key = normalize(match[1]), value = match[2].trim();
        if (!["cikis", "nereden", "varis", "nereye", "ucret", "fiyat", "iletisim", "telefon", "tel", "whatsapp"].includes(key)) continue;
        if (["cikis", "nereden"].includes(key)) job.origin = value;
        if (["varis", "nereye"].includes(key)) job.destination = value;
        if (["ucret", "fiyat"].includes(key)) job.price = value;
        if (["iletisim", "telefon", "tel", "whatsapp"].includes(key)) job.contact = value;
      }
    }
  }
  const contactText = job.contact || lines.find(line => /(?:iletişim|iletisim|telefon|tel|whatsapp)\s*[:=-]/i.test(line)) || "";
  const contactMatch = contactText.match(/(?:\+?\d[\d\s().-]{7,}\d)/);
  if (contactMatch) job.contactPhone = contactMatch[0].replace(/\D/g, "");
  return job.origin || job.destination || job.price ? job : null;
}

function jobMatchesDistrict(job, districtKey) {
  const origin = normalize(job?.origin || "");
  const district = normalize(districtKey || "");
  if (!origin || !district) return false;
  return origin === district || origin.startsWith(district + " ") || origin.startsWith(district + "-");
}

async function notifyDriverAboutMatchingJobs(driver) {
  if (!driver?.phone || driver.status !== "BOŞ" || !driver.districtKey || !activeSocket) return;
  const jid = String(driver.phone).replace(/\D/g, "") + "@s.whatsapp.net";
  for (const job of data.jobs) {
    if (!jobMatchesDistrict(job, driver.districtKey)) continue;
    job.notifiedDriverPhones ||= [];
    if (job.notifiedDriverPhones.includes(driver.phone)) continue;
    try {
      await activeSocket.sendMessage(jid, {
        text: "📍 BÖLGENİZE UYGUN İŞ BULUNDU\n" + (job.raw || "") +
          "\n\nKaynak grup: " + (job.sourceGroup || "Kaynak grup")
      });
      job.notifiedDriverPhones.push(driver.phone);
      const now = new Date().toISOString();
      const driverName = driver.name || "Şoför";
      const route = (job.origin || "Çıkış belirtilmedi") + " → " + (job.destination || "Varış belirtilmedi");
      data.events.unshift({
        at: now, type: "İLÇE İŞ EŞLEŞMESİ", phone: driver.phone,
        name: driverName, district: driver.district || driver.districtKey,
        jobId: job.id, job: route, sourceGroup: job.sourceGroup || "Kaynak grup"
      });
      if (data.groupJid) {
        await activeSocket.sendMessage(data.groupJid, {
          text: "📍 İLÇE İŞ EŞLEŞMESİ\nŞoför: " + driverName +
            "\nBölge: " + (driver.district || driver.districtKey) +
            "\nİş: " + route +
            "\nÜcret: " + (job.price || "Belirtilmedi") +
            "\nİş özelden iletildi."
        });
      }
      saveData();
    } catch (error) {
      console.error("Şoföre eşleşen iş bildirimi gönderilemedi:", driver.phone, error?.message || error);
    }
  }
}
async function notifyAvailableDriversAboutJob(job) {
  if (!job || !activeSocket) return;
  for (const driver of Object.values(data.drivers)) {
    if (driver.status === "BOŞ" && jobMatchesDistrict(job, driver.districtKey)) {
      await notifyDriverAboutMatchingJobs(driver);
    }  }
}

function isJobPost(text) {
  const raw = String(text || "").trim();
  if (!raw) return false;
  if (parseJob(raw)) return true;

  const normalizedText = normalize(raw);
  const hasFare = /\b\d{2,}(?:[.,]\d+)?\s*(?:tl|₺)?\s*\+?\s*(?:\d{2,})?\s*\+?\b/i.test(raw) ||
    /\b\d{3,}\s*(?:tl|₺)\b/i.test(raw);
  const hasDistance = /\b\d+(?:[.,]\d+)?\s*km\b/i.test(raw);
  const hasJobContext = /\b(acil|kayitli|bayan|bay|vip|transfer|havalimani|havaalani|airport|saw|semt ici|sehir ici|sehirler arasi|gidis donus|tek yon|al is|birakis|yolcu|musteri|personel|otel|ucus|sofor|surucu|is aktarimi)\b/i.test(normalizedText);
  if (hasDistance && hasFare && hasJobContext) return true;

  const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  // Slash veya yön emojisiyle yazılmış güzergâh + ücret ilanlarını da yakala.
  const routeWithFare = lines.some(line =>
    /(?:\/\/|\/|👉|➡️|→|[-–—])/.test(line) && /\d{2,}(?:[.,]\d+)?\s*\+/.test(line)
  );
  if (routeWithFare) return true;
  const shortRoute = lines.some(line =>
    /^.{2,}?\s*[-–—→>]\s*[\p{L}\d ().]+?\s+\d{2,}(?:[.,]\d+)?\s*\+?$/iu.test(line)
  );
  // Bazı kaynak gruplar kısa ilanı tire kullanmadan yazar: "ESENYURT ATAŞEHİR 1400++".
  // En az iki konum kelimesi ve satır sonunda ücret varsa ilan kabul edilir.
  const compactDistrictRoute = lines.some(line => {
    const cleaned = line.replace(/[👉➡️→]/gu, " ").replace(/[⭐🔥⚡📍💰🏁]/gu, " ").replace(/\s+/g, " ").trim();
    return /^[\p{L}\d][\p{L}\d.'’()/-]*(?:\s+[\p{L}\d][\p{L}\d.'’()/-]*){1,6}\s+\d[\d.,]*(?:\s*\+\s*\d[\d.,]*)*\s*\+*$/iu.test(cleaned);
  });
  if (shortRoute || compactDistrictRoute) return true;

  const explicitJob = /\b(is var|isimiz var|yeni is|is aktarimi|transfer|arac lazim|sofor lazim|surucu lazim)\b/i.test(normalizedText);
  const hasRouteOrTripDetail = /[-–—→>]/.test(raw) || hasDistance ||
    /\b(saw|havalimani|havaalani|airport|gidis|donus|semt ici|km)\b/i.test(normalizedText);
  return explicitJob && (hasFare || hasRouteOrTripDetail);
}

function formatForwardedJob(raw, sourceGroup) {
  const body = sanitizeForwardedJob(raw);
  return [
    "📥 ARKON İŞ AKTARIMI",
    "Kaynak grup: " + (sourceGroup || "Kaynak grup"),
    "",
    body
  ].filter((line, index) => index < 3 || line).join("\n");
}

function getQuotedMessageId(message) {
  let content = message?.message || {};
  for (let i = 0; i < 6; i++) {
    const wrapped = content.ephemeralMessage?.message || content.viewOnceMessage?.message || content.viewOnceMessageV2?.message || content.viewOnceMessageV2Extension?.message || content.documentWithCaptionMessage?.message || content.editedMessage?.message;
    if (!wrapped) break;
    content = wrapped;
  }
  return [content.extendedTextMessage, content.imageMessage, content.videoMessage, content.documentMessage].map(item => item?.contextInfo?.stanzaId).find(Boolean) || null;
}

function assignNextLead(job) {
  if (!job) return null;
  const waiting = data.leadRequests.filter(item => item.jobId === job.id && item.status === "BEKLIYOR").sort((a,b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
  const next = waiting[0];
  if (!next) {
    job.status = "SIRADA_YOK";
    job.assignedDriver = null;
    job.updatedAt = new Date().toISOString();
    saveData();
    return null;
  }
  const now = new Date().toISOString();
  next.status = "ATANDI";
  next.assignedAt = now;
  job.status = "ATANDI";
  job.assignedAt = now;
  job.updatedAt = now;
  job.assignedDriver = { name: next.name || "Şoför", phone: next.phone || "", senderJid: next.senderJid || "" };
  const driver = data.drivers[next.driverKey] || (next.phone ? data.drivers[next.phone] : null);
  if (driver) { driver.status = "DOLU"; driver.updatedAt = now; }
  data.events.unshift({ at: now, type: "OTOMATİK İŞ ATANDI", phone: next.phone || "", name: next.name || "Şoför", jobId: job.id });
  saveData();
  if (activeSocket && job.targetGroupJid && next.senderJid) {
    activeSocket.sendMessage(job.targetGroupJid, { text: "✅ İŞ ATANDI: " + (next.name || "Şoför") + "\\n" + (job.raw || "") + "\\nİş size atanmıştır.", mentions: next.phone ? [next.phone + "@s.whatsapp.net"] : [] }).catch(error => console.error("Atama bildirimi gönderilemedi:", error?.message || error));
  }
  return next;
}

function hasAdminSession(req) {
  const cookie = (req.headers.cookie || "").split(";").map(x => x.trim()).find(x => x.startsWith("arkon_admin="));
  const value = cookie ? cookie.slice("arkon_admin=".length) : "";
  if (!ADMIN_SESSION_TOKEN || value.length !== ADMIN_SESSION_TOKEN.length) return false;
  return crypto.timingSafeEqual(Buffer.from(value), Buffer.from(ADMIN_SESSION_TOKEN));
}

function isAdmin(req, res, next) {
  if (!ADMIN_PASSWORD) return res.status(503).send("ADMIN_PASSWORD ayarlanmamış.");
  const supplied = req.get("x-admin-password") || "";
  if (hasAdminSession(req) || (supplied.length === ADMIN_PASSWORD.length &&
      crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(ADMIN_PASSWORD)))) return next();
  return res.status(401).send("Oturum süresi doldu. Yeniden giriş yap.");
}

const app = express();
app.disable("etag");
app.use((req, res, next) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  next();
});
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

app.post("/admin-login", (req, res) => {
  if (!ADMIN_PASSWORD) return res.status(503).send("ADMIN_PASSWORD ayarlanmamış.");
  const supplied = String(req.body?.password || "");
  const valid = supplied.length === ADMIN_PASSWORD.length &&
    crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(ADMIN_PASSWORD));
  if (!valid) return res.status(401).send("Şifre yanlış. Geri dönüp tekrar dene.");
  res.setHeader("Set-Cookie", "arkon_admin=" + ADMIN_SESSION_TOKEN + "; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=43200");
  res.redirect(303, "/");
});

app.get("/admin-logout", (req, res) => {
  res.setHeader("Set-Cookie", "arkon_admin=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0");
  res.redirect(303, "/?login=1");
});

app.get("/admin-login", (req, res) => {
  res.setHeader("Set-Cookie", "arkon_admin=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0");
  res.redirect(303, "/?login=1");
});

app.get("/panel.js", isAdmin, (req, res) => {
  res.type("application/javascript").send(`let currentData=null;
function el(id){return document.getElementById(id);}
function safe(v){return String(v??"").replace(/[&<>"]/g,c=>c==="&"?"&amp;":c==="<"?"&lt;":c===">"?"&gt;":"&quot;");}
function renderDashboard(){
 if(!currentData)return;
 const jobs=currentData.jobs||[], drivers=Object.values(currentData.drivers||{});
 const now=new Date(); const today=[now.getFullYear(),String(now.getMonth()+1).padStart(2,"0"),String(now.getDate()).padStart(2,"0")].join("-");
 el("connection").textContent=currentData.botConnected?"BAĞLI":"BAĞLI DEĞİL";
 el("connection").className=currentData.botConnected?"good":"bad";
 el("totalJobs").textContent=jobs.length;
 el("todayJobs").textContent=jobs.filter(j=>(j.createdAt||"").slice(0,10)===today).length;
 el("freeDrivers").textContent=drivers.filter(d=>d.status==="BOŞ").length;
 el("busyDrivers").textContent=drivers.filter(d=>d.status==="DOLU").length;
 renderJobs(); renderLeads(); renderEvents();
 el("driversList").innerHTML=drivers.length?drivers.sort((a,b)=>(a.name||"").localeCompare(b.name||"")).map(d=>'<div class="item"><b>'+safe(d.name||"Şoför")+'</b> <span class="pill">'+safe(d.status||"BİLİNMİYOR")+'</span><br><span class="muted">'+safe(d.district||"Konum yok")+' · '+safe(d.phone||"")+'</span><br><button data-driver-phone="'+safe(d.phone)+'" data-driver-status="BOŞ">BOŞ yap</button><button class="secondary" data-driver-phone="'+safe(d.phone)+'" data-driver-status="DOLU">DOLU yap</button></div>').join(""):"Henüz sürücü kaydı yok.";
 el("driversList").querySelectorAll("button[data-driver-phone]").forEach(button=>button.addEventListener("click",()=>setDriverStatus(button.dataset.driverPhone,button.dataset.driverStatus)));
}
function renderLeads(){
 if(!currentData)return;
 const leads=(currentData.leadRequests||[]).filter(l=>["ATANDI","BEKLIYOR"].includes(l.status)).sort((a,b)=>new Date(b.createdAt||0)-new Date(a.createdAt||0)).slice(0,100);
 el("leadsList").innerHTML=leads.length?leads.map(l=>'<div class="item"><b>'+safe(l.name||"İsimsiz şoför")+'</b> <span class="pill">'+(l.status==="ATANDI"?"İŞ ATANDI":"ATAMA BEKLİYOR")+'</span><br><span class="muted">'+safe(l.job||"İlan bilgisi yok")+'</span><br>'+safe(l.phone||"Numara yok")+' · '+safe(l.sourceGroup||"Kaynak grup")+(l.status==="BEKLIYOR"?'<br><button type="button" data-lead-id="'+safe(l.id)+'">BU İŞİ BU ŞOFÖRE ATA</button>':'<br><span class="good">Bu talep atanmış.</span>')+'</div>').join(""):"Henüz şoför talebi yok.";
 el("leadsList").querySelectorAll("button[data-lead-id]").forEach(button=>button.addEventListener("click",()=>assignLead(button.dataset.leadId)));
}
async function assignLead(leadId){
 const button=[...document.querySelectorAll("#leadsList button[data-lead-id]")].find(b=>b.dataset.leadId===leadId);
 if(button){button.disabled=true;button.textContent="ATANIYOR...";}
 try{
  const r=await fetch("/api/assign-job",{method:"POST",headers:{"content-type":"application/json"},credentials:"same-origin",body:JSON.stringify({leadId})});
  const result=await r.json().catch(()=>({error:"Sunucu yanıtı okunamadı."}));
  el("out").textContent=r.ok?"İş şoföre atandı. WhatsApp bildirimi gönderim durumu kayıt altına alındı.":(result.error||"Atama yapılamadı.");
  await loadData();
 }catch(error){el("out").textContent="Atama isteği başarısız: "+(error.message||error);if(button){button.disabled=false;button.textContent="BU İŞİ BU ŞOFÖRE ATA";}}
}
function renderJobs(){
 if(!currentData)return;
 const q=(el("jobSearch")?.value||"").toLocaleLowerCase("tr-TR");
 const jobs=(currentData.jobs||[]).filter(j=>[j.origin,j.destination,j.price,j.sourceGroup,j.raw].join(" ").toLocaleLowerCase("tr-TR").includes(q)).slice(0,30);
 el("jobsList").innerHTML=jobs.length?jobs.map(j=>'<div class="item"><b>'+safe(j.origin||"Çıkış belirtilmedi")+' → '+safe(j.destination||"Varış belirtilmedi")+'</b> <span class="pill">'+safe(j.price||"Ücret yok")+'</span><br><span class="muted">'+safe(j.sourceGroup||"Hedef grup")+'</span><div>'+safe((j.raw||"").slice(0,260))+'</div></div>').join(""):"Aramayla eşleşen ilan yok.";
}
function renderEvents(){
 if(!currentData)return;
 const events=(currentData.events||[]).filter(e=>e.type==="İLÇE İŞ EŞLEŞMESİ").slice(0,30);
 el("matchEvents").innerHTML=events.length?events.map(e=>'<div class="item"><b>'+safe(e.name||"Şoför")+'</b> <span class="pill">ÖZELDEN GÖNDERİLDİ</span><br><span class="muted">'+safe(e.district||"Bölge yok")+' · '+safe(e.phone||"")+'</span><br>'+safe(e.job||"İş bilgisi yok")+'<br><span class="muted">'+safe(e.sourceGroup||"Kaynak grup")+' · '+safe(e.at||"")+'</span></div>').join(""):"Henüz ilçe eşleşmesi yok.";
}
async function registerDriver(){
 const name=el("driverName").value.trim(),phone=el("driverPhone").value.trim();
 const r=await fetch("/api/register-driver",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({name,phone})});
 const result=await r.json().catch(()=>({error:"Kayıt yapılamadı"}));
 el("out").textContent=r.ok?"Şoför kaydedildi.":(result.error||"Kayıt yapılamadı.");
 if(r.ok){el("driverName").value="";el("driverPhone").value="";loadData();}
}
async function setDriverStatus(phone,status){
 const r=await fetch("/api/driver-status",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({phone,status})});
 const result=await r.json().catch(()=>({error:"İşlem başarısız"}));
 el("out").textContent=r.ok?"Şoför durumu güncellendi.":(result.error||"İşlem başarısız");
 if(r.ok)loadData();
}
async function loadQr(){
 const r=await fetch("/api/qr",{credentials:"same-origin",cache:"no-store"});
 if(!r.ok){el("out").textContent=await r.text();return;}
 const d=await r.json();
 el("qrbox").innerHTML=d.connected?"<p>WhatsApp zaten bağlı.</p>":(d.qr?'<img alt="WhatsApp QR kodu" style="width:280px;max-width:100%;background:white;padding:10px;border-radius:8px" src="'+d.qr+'"><p>WhatsApp > Bağlı cihazlar > Cihaz bağla bölümünden okut.</p>':"<p>QR henüz hazır değil. Birkaç saniye sonra tekrar dene.</p>");
}
async function loadData(){
 try{
  el("out").textContent="Veriler sunucudan alınıyor...";
  const r=await fetch("/api/data",{credentials:"same-origin",cache:"no-store"});
  if(!r.ok){el("out").textContent=await r.text();return;}
  currentData=await r.json();renderDashboard();
  const target=el("targetGroup"),groups=currentData.groups||[];
  target.innerHTML="";
  groups.forEach(g=>{const o=document.createElement("option");o.value=g.id;o.textContent=g.subject;target.append(o);});
  target.value=groups.some(g=>g.id===currentData.groupJid)?currentData.groupJid:"";
  const root=el("groups");root.innerHTML="";
  groups.filter(g=>g.id!==target.value).forEach(g=>{const label=document.createElement("label");label.style.display="block";label.style.padding="8px";const cb=document.createElement("input");cb.type="checkbox";cb.value=g.id;cb.checked=(currentData.monitoredGroupJids||[]).includes(g.id);label.append(cb,document.createTextNode(" "+g.subject));root.append(label);});
  el("out").textContent="Botun bulunduğu grup: "+groups.length+" | Seçili kaynak grup: "+(currentData.monitoredGroupJids||[]).length;
 }catch(e){el("out").textContent="Panel yüklenemedi: "+(e.message||e);}
}
async function saveGroups(){
 const groupJids=[...document.querySelectorAll("#groups input:checked")].map(x=>x.value);
 const targetGroupJid=el("targetGroup").value;
 const r=await fetch("/api/monitored-groups",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({groupJids,targetGroupJid})});
 el("out").textContent=await r.text();if(r.ok)loadData();
}
window.addEventListener("error",e=>{if(el("out"))el("out").textContent="Panel JavaScript hatası: "+(e.message||"bilinmeyen hata");});
window.addEventListener("unhandledrejection",e=>{if(el("out"))el("out").textContent="Panel isteği başarısız: "+(e.reason?.message||e.reason||"bilinmeyen hata");});
const startPanel=()=>{loadData();setInterval(loadData,15000);};
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",startPanel,{once:true});else startPanel();`);
});
 
app.get("/", (req, res) => {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");  if (!hasAdminSession(req)) return res.type("html").send('<!doctype html><html lang="tr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ARKON Giriş</title><body style="font:16px Arial;background:#0d121b;color:#eef2f8;max-width:420px;margin:15vh auto;padding:20px"><h1 style="color:#9bbcff">ARKON</h1><p>Yönetim paneline giriş</p><form method="post" action="/admin-login"><input name="password" type="password" required autofocus autocomplete="current-password" placeholder="Yönetici şifresi" style="padding:14px;width:92%;margin:8px 0;background:#151e2c;color:white;border:1px solid #344158;border-radius:8px"><button type="submit" style="padding:13px 20px;background:#356bd6;color:white;border:0;border-radius:8px;width:100%">Giriş yap</button></form></body></html>');
  res.type("html").send(`<!doctype html>
<html lang="tr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ARKON Yönetim</title>
<style>
*{box-sizing:border-box}body{font:15px Arial,sans-serif;max-width:1100px;margin:24px auto;padding:0 14px;background:#0d121b;color:#eef2f8}
h1{color:#9bbcff;margin-bottom:6px}h2{font-size:18px;margin:4px 0 14px;color:#dce7fb}
input,select{padding:11px;border-radius:8px;border:1px solid #344158;background:#151e2c;color:#fff;max-width:100%}
button{padding:11px 15px;border:0;border-radius:8px;background:#356bd6;color:white;font-weight:600;margin:4px 3px 4px 0}
button.secondary{background:#29364a}.muted{color:#9ba9bd;font-size:13px}
.panel{background:#151e2c;border:1px solid #29364a;border-radius:12px;padding:15px;margin:14px 0}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:10px;margin:14px 0}
.stat{background:#151e2c;border:1px solid #29364a;border-radius:12px;padding:14px}.stat b{display:block;font-size:25px;margin-top:8px;color:#fff}
.item{padding:11px 0;border-bottom:1px solid #29364a}.item:last-child{border:0}
.pill{display:inline-block;border-radius:20px;padding:4px 8px;background:#263750;color:#c9dcff;font-size:12px}
.good{color:#8ee0ad}.bad{color:#ff9b9b}label.group{display:block;padding:7px;border-bottom:1px solid #29364a}
pre{white-space:pre-wrap;background:#101722;padding:13px;border-radius:10px;overflow:auto}
</style>
<h1>ARKON Yönetim Paneli</h1>
<p class="muted">WhatsApp iş aktarımı ve sürücü yönetimi · <a href="/admin-logout" style="color:#9bbcff">Çıkış yap</a></p>
<div class="panel">
 <button id="refreshBtn" type="button" onclick="loadData()">Verileri yenile</button><button id="qrBtn" class="secondary" type="button" onclick="loadQr()">QR / bağlantı</button>
 <div id="qrbox"></div>
</div>
<div class="cards">
 <div class="stat">WhatsApp <b id="connection">Kontrol edilmedi</b></div>
 <div class="stat">Toplam ilan <b id="totalJobs">-</b></div>
 <div class="stat">Bugünkü ilan <b id="todayJobs">-</b></div>
 <div class="stat">Müsait sürücü <b id="freeDrivers">-</b></div>
 <div class="stat">Dolu sürücü <b id="busyDrivers">-</b></div>
</div>
<div class="panel"><h2>Şoför talepleri</h2><p class="muted">V yazan şoförler burada görünür. Atama için tek dokunuş yeterli.</p><div id="leadsList" class="muted">Henüz talep yok.</div></div>
<div class="panel"><h2>İlçe iş eşleşmeleri</h2><p class="muted">Özelden gönderilen eşleşmeler burada görünür.</p><div id="matchEvents" class="muted">Henüz ilçe eşleşmesi yok.</div></div>
<details class="panel" open><summary style="cursor:pointer;font-weight:700;color:#dce7fb">İş ilanları · son 30 ilan</summary><input id="jobSearch" placeholder="İlanlarda ara..." oninput="renderJobs()"><div id="jobsList" class="muted">Henüz veri yok.</div></details>
<details class="panel"><summary style="cursor:pointer;font-weight:700;color:#dce7fb">Şoför listesi / kayıt</summary><p><input id="driverName" placeholder="Şoför adı"><input id="driverPhone" placeholder="Telefon (05...)"><button onclick="registerDriver()">Şoförü kaydet</button></p><div id="driversList" class="muted">Henüz veri yok.</div></details>
<details class="panel" open>
 <summary style="cursor:pointer;font-weight:700;color:#dce7fb">Grup aktarım ayarları · tüm gruplar</summary>
 <p class="muted">İşlerin alınacağı kaynak grupları ve aktarımın yapılacağı hedef grup.</p>
 <p><b>Hedef grup:</b> <select id="targetGroup"><option value="">Önce grupları getir</option></select></p>
 <div id="groups" style="max-height:420px;overflow:auto"></div><p><button onclick="saveGroups()">Hedefi ve kaynak grupları kaydet</button></p>
</details>
<pre id="out">Panel yükleniyor...</pre>
<script src="/panel.js?v=20261212-2" onerror="document.getElementById('out').textContent='Panel kodu yüklenemedi'"></script>
</body></html>`);
});

app.get("/health", (req, res) => res.json({ ok: true, bot: "ARKON" }));
app.get("/api/data", isAdmin, (req, res) => res.json({ ...data, botConnected: whatsappConnected }));
app.post("/api/driver-status", isAdmin, (req, res) => {
  const phone = String(req.body?.phone || "").replace(/\D/g, "");
  const status = req.body?.status;
  if (!phone || !["BOŞ", "DOLU"].includes(status)) {
    return res.status(400).json({ error: "Telefon veya durum geçersiz." });
  }
  const driver = data.drivers[phone];
  if (!driver) return res.status(404).json({ error: "Sürücü bulunamadı." });
  driver.status = status;
  driver.updatedAt = new Date().toISOString();
  data.events.unshift({ at: driver.updatedAt, type: status, phone, name: driver.name || "Sürücü", source: "Yönetim paneli" });
  saveData();
  res.json({ ok: true, phone, status });
});
app.post("/api/register-driver", isAdmin, (req, res) => {
  const name = String(req.body?.name || "").trim().slice(0,80);
  const phone = String(req.body?.phone || "").replace(/\D/g, "").replace(/^0/, "90");
  if (!name || phone.length < 10 || phone.length > 15) return res.status(400).json({ error: "Şoför adı ve geçerli telefon numarası gerekli." });
  const old = data.drivers[phone] || {};
  data.drivers[phone] = { ...old, name, phone, senderJid: old.senderJid || phone + "@s.whatsapp.net", status: old.status || "BOŞ", registered: true, updatedAt: new Date().toISOString() };
  saveData();
  res.json({ ok: true, driver: data.drivers[phone] });
});
app.post("/api/assign-job", isAdmin, (req, res) => {
  const leadId = String(req.body?.leadId || "");
  const lead = data.leadRequests.find(item => item.id === leadId);
  if (!lead) return res.status(404).json({ error: "Şoför talebi bulunamadı." });
  if (lead.status === "ATANDI") return res.status(409).json({ error: "Bu talep zaten atanmış." });
  const job = data.jobs.find(item => item.id === lead.jobId);
  if (!job) return res.status(404).json({ error: "İlan bulunamadı." });
  if (job.status === "ATANDI") return res.status(409).json({ error: "Bu iş başka bir şoföre atanmış." });
  const now = new Date().toISOString();
  lead.status = "ATANDI";
  lead.assignedAt = now;
  job.status = "ATANDI";
  job.assignedAt = now;
  job.assignedDriver = { name: lead.name || "Şoför", phone: lead.phone || "", senderJid: lead.senderJid || "" };
  const driver = data.drivers[lead.driverKey || lead.phone || ("jid:" + (lead.senderJid || ""))];
  if (driver) { driver.status = "DOLU"; driver.updatedAt = now; }
  data.events.unshift({ at: now, type: "İŞ ATANDI", phone: lead.phone || "", name: lead.name || "Şoför", jobId: job.id });
  saveData();
  const targetJid = job.targetGroupJid || data.groupJid;
  const assignmentText = "✅ İŞ ATANDI\nŞoför: " + (lead.name || "Şoför") + "\nTelefon: " + (lead.phone || "Kayıtlı numara") + "\n\n" + (job.raw || job.job || "İlan");
  if (activeSocket && whatsappConnected) {
    const privateJid = lead.phone ? String(lead.phone).replace(/\D/g, "") + "@s.whatsapp.net" : (lead.senderJid || "");
    if (privateJid) activeSocket.sendMessage(privateJid, { text: "✅ Talep ettiğin iş sana atandı.\n\n" + (job.raw || "İlan bilgisi") }).catch(error => console.error("Şoför atama özel bildirimi gönderilemedi:", error?.message || error));
    if (targetJid) activeSocket.sendMessage(targetJid, { text: assignmentText, mentions: lead.phone ? [String(lead.phone).replace(/\D/g, "") + "@s.whatsapp.net"] : [] }).catch(error => console.error("Grup atama bildirimi gönderilemedi:", error?.message || error));
  }
  res.json({ ok: true, jobId: job.id, leadId, notificationQueued: Boolean(activeSocket && whatsappConnected) });
});
app.get("/qr", isAdmin, (req, res) => {
  res.type("html").send(`<!doctype html><html lang="tr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="5"><title>WhatsApp QR</title><body style="font:16px Arial;background:#0d121b;color:#eef2f8;text-align:center;padding:24px"><h2>WhatsApp bağlantısı</h2>${whatsappConnected ? "<h3>WhatsApp zaten bağlı.</h3>" : currentQrDataUrl ? '<img alt="WhatsApp QR" style="width:min(88vw,360px);background:white;padding:12px;border-radius:12px" src="' + currentQrDataUrl + '"><p>Diğer telefondan WhatsApp → Bağlı cihazlar → Cihaz bağla ile okut.</p>' : "<p>QR henüz hazır değil. Sayfa 5 saniyede bir yenileniyor.</p>"}<p><a style="color:#9bbcff" href="/">Yönetim paneline dön</a></p></body></html>`);
});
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
  data.groupSettingsInitialized = true;
  saveData();
  res.json({ ok: true, groupSubject: data.groupSubject || null, monitoredGroupJids: data.monitoredGroupJids });
});

app.listen(PORT, () => console.log("ARKON panel listening on", PORT));

let socketStarting = false;
let activeSocket = null;
let reconnectTimer = null;

function scheduleWhatsAppReconnect(delay = 5000) {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startWhatsApp().catch(error => {
      console.error("ARKON yeniden bağlantı başlatma hatası:", error?.stack || error);
      scheduleWhatsAppReconnect(10000);
    });
  }, delay);
}

async function startWhatsApp() {
  if (socketStarting || activeSocket) return;
  socketStarting = true;
  try {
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
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false
  });

  activeSocket = sock;
  socketStarting = false;
  let groupsLoaded = false;
  let messageQueue = Promise.resolve();

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async update => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      currentQrDataUrl = await QRCode.toDataURL(qr);
      whatsappConnected = false;
      console.log("\nARKON WhatsApp QR kodu (bot numarasıyla okut):");
      qrcode.generate(qr, { small: true });
    }
    if (connection === "open" && !groupsLoaded) {
      groupsLoaded = true;
      whatsappConnected = true;
      currentQrDataUrl = null;
      console.log("ARKON WhatsApp bağlantısı kuruldu.");
      let groups;
      try {
        groups = await sock.groupFetchAllParticipating();
      } catch (error) {
        groupsLoaded = false;
        console.error("ARKON GRUP LİSTESİ ALINAMADI:", error?.stack || error);
        return;
      }
      data.groups = Object.values(groups).map(g => ({ id: g.id, subject: g.subject || "İsimsiz grup" }));
      console.log("WhatsApp grup listesi yüklendi:", data.groups.length, "grup. Hedef grup araması:", GROUP_NAME);
      // Yeni kalıcı veri alanı boşsa kaynak grupları varsayılan olarak izle.
      if (!data.groupSettingsInitialized && data.monitoredGroupJids.length === 0) {
        data.monitoredGroupJids = data.groups
          .filter(group => normalize(group.subject) !== normalize(GROUP_NAME))
          .map(group => group.id);
        data.groupSettingsInitialized = true;
        console.log("İlk kurulum: hedef dışındaki tüm katılınmış gruplar kaynak olarak etkinleştirildi:", data.monitoredGroupJids.length);
      }
      // Preserve the explicitly selected target JID across reconnects.
      // Never replace it by a name-based guess or clear it when metadata is temporarily missing.
      const savedTarget = data.groupJid
        ? Object.values(groups).find(g => g.id === data.groupJid)
        : null;
      const target = savedTarget || (!data.groupJid
        ? Object.values(groups).find(g => normalize(g.subject) === normalize(data.groupSubject || GROUP_NAME))
        : null);
      if (target) {
        data.groupJid = target.id;
        data.groupSubject = target.subject || data.groupSubject || GROUP_NAME;
        saveData();
        console.log("Sabit hedef grup:", data.groupSubject, data.groupJid);
      } else if (data.groupJid) {
        console.log("Kayıtlı hedef grup geçici olarak listede yok; hedef JID korunuyor:", data.groupJid);
      } else {
        console.error("HEDEF GRUP BULUNAMADI:", GROUP_NAME, "| Bot hesabı bu gruba katılmalı. Mevcut gruplar:", data.groups.map(g => g.subject).join(" | "));
      }
      saveData();
    }
    if (connection === "close") {
      whatsappConnected = false;
      if (activeSocket === sock) activeSocket = null;
      const code = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = code === DisconnectReason.loggedOut;
      console.error("WhatsApp bağlantısı kapandı:", JSON.stringify({
        statusCode: code || null,
        loggedOut,        reason: lastDisconnect?.error?.message || "Bilinmeyen bağlantı kesilmesi"
      }));
      if (loggedOut) {
        // Quarantine the logged-out credentials instead of deleting them.
        try {
          if (fs.existsSync(AUTH_DIR)) {
            fs.renameSync(AUTH_DIR, AUTH_DIR + ".logged-out-" + Date.now());
          }
          fs.mkdirSync(AUTH_DIR, { recursive: true });
        } catch (error) {
          console.error("Eski oturum karantinaya alınamadı:", error?.message || error);
        }
      }
      scheduleWhatsAppReconnect(loggedOut ? 1500 : 5000);
    }
  });

  sock.ev.on("messages.upsert", upsert => {
    messageQueue = messageQueue.then(async () => {
    const { messages = [], type } = upsert || {};
    if (type !== "notify") return;
    for (const message of messages) {
      try {
        if (!message.message || message.key?.fromMe) continue;
        const jid = message.key?.remoteJid;
        const isGroup = Boolean(jid && jid.endsWith("@g.us"));
        const isPrivate = Boolean(jid && jid.endsWith("@s.whatsapp.net"));
        if (!isGroup && !isPrivate) continue;
        if (isGroup) {
          const knownGroup = data.groups.find(group => group.id === jid);
          const selected = jid === data.groupJid || data.monitoredGroupJids.includes(jid);
          console.log("ARKON GRUP MESAJI:", JSON.stringify({ group: knownGroup?.subject || "Bilinmeyen grup", jid, selected, target: jid === data.groupJid }));
          if (!selected) continue;
        }

        const text = extractMessageText(message);
        if (!text.trim()) {
          if (isGroup) console.log("ARKON: Seçili gruptan metinsiz/görsel içerik geldi:", jid);
          continue;
        }

        const sender = isGroup ? (message.key.participant || jid) : jid;
        const senderName = message.pushName || sender.split("@")[0];
        const phone = sender.split("@")[0];
        const body = text.trim();
        const normalized = normalize(body);
        const now = new Date().toISOString();

        if (isGroup && jid === data.groupJid) {
          const availability = body.match(/^(?:(.+?)\\s+)?(boş|bos)$/i);
          const groupDriverPhoneJid = [message.key?.participantAlt, message.key?.participant]
            .filter(value => typeof value === "string")
            .find(value => value.endsWith("@s.whatsapp.net"));
          if (availability || /^dolu$/i.test(normalized)) {
            if (!groupDriverPhoneJid) {
              await sock.sendMessage(jid, { text: "ARKON: Numaranı eşleştiremedim. Şoförün kayıtlı WhatsApp numarasıyla yazmalı." });
              continue;
            }
            const driverPhone = groupDriverPhoneJid.split("@")[0];
            const existingDriver = data.drivers[driverPhone] || {};
            const district = availability?.[1]?.trim() || existingDriver.district || "";
            const isAvailable = Boolean(availability);
            data.drivers[driverPhone] = {
              ...existingDriver,
              phone: driverPhone,
              name: existingDriver.name || senderName,
              district,
              districtKey: district ? normalize(district) : (existingDriver.districtKey || ""),
              status: isAvailable ? "BOŞ" : "DOLU",
              updatedAt: now
            };
            data.events.unshift({ at: now, type: isAvailable ? "BOŞ" : "DOLU", phone: driverPhone, name: data.drivers[driverPhone].name, district });
            saveData();
            if (isAvailable) await notifyDriverAboutMatchingJobs(data.drivers[driverPhone]);
            await sock.sendMessage(jid, { text: isAvailable
              ? "✅ " + data.drivers[driverPhone].name + " BOŞ olarak kaydedildi." + (district ? " Bölge: " + district : "") + " Eşleşen işler özelden gönderilecek."
              : "✅ " + data.drivers[driverPhone].name + " DOLU olarak kaydedildi." });
            continue;
          }
        }

        if (isPrivate) {
          const availability = body.match(/^(.+?)\s+(boş|bos)$/i);
          if (availability) {
            const district = availability[1].trim();
            data.drivers[phone] = { phone, name: senderName, district, districtKey: normalize(district), status: "BOŞ", updatedAt: now };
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
          // Ignore unrelated private messages; do not repeatedly send unsolicited instructions.
          continue;
        }

        if (jid !== data.groupJid) {
          const sourceGroup = data.groups.find(group => group.id === jid);
          if (!isJobPost(body)) {
            console.log("ARKON İLAN FİLTRESİ REDDETTİ:", JSON.stringify({ group: sourceGroup?.subject || jid, sample: body.slice(0, 300) }));
            continue;
          }
          const fingerprint = createJobFingerprint(body);
          if (data.jobs.some(existing => existing.fingerprint === fingerprint || (existing.raw && createJobFingerprint(existing.raw) === fingerprint))) {
            console.log("ARKON TEKRAR İLANI ATLADI:", sourceGroup?.subject || jid);
            continue;
          }
          const parsedJob = parseJob(body) || {};
          const sourceJob = {
            ...parsedJob,
            id: Date.now().toString(), raw: body, createdAt: now, fingerprint,
            groupJid: jid, sourceGroup: sourceGroup?.subject || "Kaynak grup",
            notifiedDriverPhones: []
          };
          const forwarded = formatForwardedJob(body, sourceJob.sourceGroup);
          if (!data.groupJid) {
            console.error("ARKON AKTARIM DURDU: Kayıtlı hedef grup JID yok.");
            continue;
          }
          try {
            const sentMessage = await sock.sendMessage(data.groupJid, { text: forwarded });
            sourceJob.forwardedMessageId = sentMessage?.key?.id || null;
            sourceJob.targetGroupJid = data.groupJid;
            console.log("ARKON AKTARIM BAŞARILI:", JSON.stringify({ source: sourceJob.sourceGroup, target: data.groupSubject || data.groupJid, forwardedMessageId: sourceJob.forwardedMessageId }));
          } catch (error) {
            console.error("ARKON AKTARIM BAŞARISIZ:", JSON.stringify({ source: sourceJob.sourceGroup, target: data.groupSubject || data.groupJid, error: error?.message || String(error) }));
            continue;
          }
          data.jobs.unshift(sourceJob);
          data.jobs = data.jobs.slice(0, 1000);
          saveData();
          await notifyAvailableDriversAboutJob(sourceJob);
          continue;
        }

        const quotedMessageId = getQuotedMessageId(message);
        if (quotedMessageId) {
          const requestedJob = data.jobs.find(item => item.forwardedMessageId === quotedMessageId && (!item.targetGroupJid || item.targetGroupJid === jid));
          if (requestedJob) {
            const participants = [message.key?.participantAlt, message.key?.participant].filter(Boolean);
            const phoneJid = participants.find(value => value.endsWith("@s.whatsapp.net")) || "";
            const senderJid = phoneJid || participants[0] || "";
            const phone = phoneJid ? phoneJid.split("@")[0] : "";
            const requestIdentity = senderJid || message.key?.id || "";
            const driverKey = phone || ("jid:" + requestIdentity);
            const driver = data.drivers[driverKey] || (phone ? data.drivers[phone] : null);
            if (/^v$/i.test(body)) {
              if (!driver || !driver.registered) {
                const noticeKey = requestedJob.id + ":" + requestIdentity;
                if (!data.unregisteredNotices.includes(noticeKey)) {
                  data.unregisteredNotices.push(noticeKey);
                  data.unregisteredNotices = data.unregisteredNotices.slice(-2000);
                  saveData();
                  await sock.sendMessage(jid, { text: "Bu iş için önce şoförün ARKON paneline kaydedilmesi gerekiyor." });
                }
                continue;
              }
              const duplicate = data.leadRequests.some(item => item.jobId === requestedJob.id && item.senderJid === requestIdentity && ["ATANDI","BEKLIYOR"].includes(item.status));
              if (!duplicate) {
                const leadId = Date.now().toString() + "-" + Math.random().toString(36).slice(2, 8);
                data.leadRequests.push({ id: leadId, jobId: requestedJob.id, job: requestedJob.raw || "İlan", sourceGroup: requestedJob.sourceGroup || "Kaynak grup", name: driver.name || senderName, phone: driver.phone || phone, senderJid: requestIdentity, driverKey, status: "BEKLIYOR", createdAt: now, replyMessageId: message.key?.id || null });
                requestedJob.targetGroupJid = requestedJob.targetGroupJid || jid;
                saveData();
                await sock.sendMessage(jid, { text: "📥 Şoför talebin kaydedildi. İş, yönetim panelinden sana atandığında bildirim alacaksın." });
              }
              continue;
            }
            if (/^(iptal|pas|alamam|gelemem|vazgectim|baska isi aldim)(\b|$)/i.test(normalized)) {
              const lead = data.leadRequests.find(item => item.jobId === requestedJob.id && item.senderJid === requestIdentity && ["ATANDI","BEKLIYOR"].includes(item.status));
              if (lead) {
                const wasAssigned = lead.status === "ATANDI";
                lead.status = "IPTAL";
                lead.cancelledAt = now;
                const linkedDriver = data.drivers[lead.driverKey] || (lead.phone ? data.drivers[lead.phone] : null);
                if (linkedDriver) { linkedDriver.status = "BOŞ"; linkedDriver.updatedAt = now; }
                if (wasAssigned) {
                  requestedJob.status = "BEKLIYOR";
                  requestedJob.assignedDriver = null;
                  requestedJob.assignedAt = null;
                  const next = assignNextLead(requestedJob);
                  await sock.sendMessage(jid, { text: next ? "↪️ Önceki şoför işi bıraktı. Sıradaki şoföre atandı: " + next.name : "⚠️ İş bırakıldı. Bekleyen başka şoför yok." });
                } else {
                  saveData();
                  await sock.sendMessage(jid, { text: "Talebiniz yedek sırasından çıkarıldı." });
                }
              }
              continue;
            }
          }
        }

        const job = parseJob(body);
        if (job) {
          const fingerprint = crypto.createHash("sha256").update(normalize(body)).digest("hex");
          if (data.jobs.some(existing => existing.fingerprint === fingerprint)) continue;
          job.id = Date.now().toString();
          job.fingerprint = fingerprint;
          job.groupJid = jid;
          data.jobs.unshift(job);
          data.jobs = data.jobs.slice(0, 1000);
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
              text: `ARKON eşleşme: ${tags}\\nÇıkış: ${job.origin || "Belirtilmedi"}\\nVarış: ${job.destination || "Belirtilmedi"}\\nÜcret: ${job.price || "Belirtilmedi"}`,
              mentions
            });
          } else {
            await sock.sendMessage(jid, { text: "ARKON: İş kaydedildi. Uygun BOŞ sürücü bulunamadı." });
          }
        }
      } catch (error) {
        console.error("ARKON MESAJ İŞLEME HATASI:", JSON.stringify({
          jid: message?.key?.remoteJid || null,
          messageId: message?.key?.id || null,
          error: error?.message || String(error)
        }));
      }
    }
    }).catch(error => {
      console.error("ARKON MESAJ KUYRUĞU HATASI:", error?.stack || error);
    });
  });
  } catch (error) {
    socketStarting = false;
    if (activeSocket) activeSocket = null;
    console.error("ARKON WhatsApp başlatma hatası:", error?.stack || error);
    scheduleWhatsAppReconnect(10000);
  }
}

startWhatsApp().catch(error => {
  console.error("ARKON başlatılamadı:", error?.stack || error);
  scheduleWhatsAppReconnect(10000);
});