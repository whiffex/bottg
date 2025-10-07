require('dotenv').config();
const { Telegraf, Markup } = require('telegraf');
const Database = require('better-sqlite3');
const { setupAdmin } = require('./admin');
const { setupMarket } = require('./market');

// --- Görsel (PNG) üretimi için node-canvas (opsiyonel fallback'li) ---
let CanvasCreate = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { createCanvas } = require('canvas');
  CanvasCreate = createCanvas;
} catch (_) {
  console.warn('⚠️ canvas modülü yok. /admin görselini metin listesi olarak yollarım. Kurmak için: npm i canvas');
}

const BOT_USERNAME = 'testwh_bot';
const bot = new Telegraf(process.env.BOT_TOKEN);
const db = new Database('bot.db');

// ---------- SQLITE PERF ----------
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('temp_store = MEMORY');
db.pragma('cache_size = -20000');

// ---------- SCHEMA ----------
db.exec(`
CREATE TABLE IF NOT EXISTS users(
  user_id INTEGER PRIMARY KEY,
  username TEXT,
  joined_channel INTEGER DEFAULT 0,
  joined_checked_at INTEGER,            -- son doğrulama (unix sec)
  referrer_id INTEGER,
  rewarded INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS referrals(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  referrer_id INTEGER NOT NULL,
  referred_id INTEGER NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS referral_codes(
  code TEXT PRIMARY KEY,
  referrer_id INTEGER NOT NULL
);
`);
try{ db.exec("ALTER TABLE users ADD COLUMN rewarded INTEGER DEFAULT 0"); }catch{}
try{ db.exec("ALTER TABLE users ADD COLUMN joined_checked_at INTEGER"); }catch{}
try{ db.exec("CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals(referrer_id);"); }catch{}

// ---------- QUERIES ----------
const getUser            = db.prepare('SELECT * FROM users WHERE user_id=?');
const upsertUser         = db.prepare('INSERT OR IGNORE INTO users (user_id,username,referrer_id) VALUES (?,?,?)');
const setJoined          = db.prepare('UPDATE users SET joined_channel=1, joined_checked_at=? WHERE user_id=?');
const setLeft            = db.prepare('UPDATE users SET joined_channel=0, joined_checked_at=? WHERE user_id=?');
const setRewarded        = db.prepare('UPDATE users SET rewarded=1 WHERE user_id=?');
const insertReferral     = db.prepare('INSERT OR IGNORE INTO referrals (referrer_id,referred_id) VALUES (?,?)');

const countRefDone = db.prepare(`
  SELECT COUNT(*) AS c
  FROM referrals r
  JOIN users u ON u.user_id=r.referred_id
  WHERE r.referrer_id=? AND u.joined_channel=1
`);
const listReferred       = db.prepare('SELECT referred_id FROM referrals WHERE referrer_id=?');

// Süpürge için: en eski kontrolden başlayarak küçük parti al
const listReferredForSweep = db.prepare(`
  SELECT r.referred_id AS uid, COALESCE(u.joined_checked_at, 0) AS ts
  FROM referrals r
  LEFT JOIN users u ON u.user_id = r.referred_id
  ORDER BY ts ASC
  LIMIT ?
`);

const getCodeByUser      = db.prepare('SELECT code FROM referral_codes WHERE referrer_id=?');
const getCodeInfo        = db.prepare('SELECT referrer_id FROM referral_codes WHERE code=?');
const insertCode         = db.prepare('INSERT INTO referral_codes (code,referrer_id) VALUES (?,?)');

// 🔒 ref kilidi için ek sorgular
const getReferralOfUser  = db.prepare('SELECT referrer_id FROM referrals WHERE referred_id=?');
const setReferrerIfNull  = db.prepare('UPDATE users SET referrer_id=? WHERE user_id=? AND referrer_id IS NULL');

// 🔎 Admin liste sorgusu: her kullanıcı ve KAÇ DOĞRULANMIŞ daveti var
const listUsersWithCounts = db.prepare(`
  SELECT
    u.user_id,
    COALESCE(u.username, '-') AS username,
    SUM(CASE WHEN u2.joined_channel = 1 THEN 1 ELSE 0 END) AS invites_verified,
    COUNT(r.referred_id) AS invites_total
  FROM users u
  LEFT JOIN referrals r ON r.referrer_id = u.user_id
  LEFT JOIN users u2 ON u2.user_id = r.referred_id
  GROUP BY u.user_id
  ORDER BY invites_verified DESC, invites_total DESC, u.user_id ASC
  LIMIT 200
`);

// ---------- HELPERS ----------
function ensureUser(ctx, referrerIdMaybe){
  const uid = ctx.from.id;
  const uname = ctx.from.username || null;
  const u = getUser.get(uid);

  if (!u) {
    // İlk kez görülen kullanıcı → varsa referrer’i KİLİTLE
    upsertUser.run(uid, uname, referrerIdMaybe || null);
    if (referrerIdMaybe && referrerIdMaybe !== uid) {
      insertReferral.run(referrerIdMaybe, uid); // UNIQUE(referred_id) korur
    }
    return;
  }

  // Kullanıcı var ama referrer tanımlı değilse → bir defalık claim hakkı
  if (referrerIdMaybe && !u.referrer_id && referrerIdMaybe !== uid) {
    const existingRef = getReferralOfUser.get(uid);
    if (!existingRef) {
      try {
        setReferrerIfNull.run(referrerIdMaybe, uid); // sadece boşsa set
        insertReferral.run(referrerIdMaybe, uid);     // ilk ve tek satır
      } catch(_) { /* zaten varsa sessizce geç */ }
    }
  }
}

function inviteCount(uid){
  const row = countRefDone.get(uid);
  return row ? row.c : 0;
}
function myInviteLink(ctx){
  return `https://t.me/${BOT_USERNAME}?start=ref_${ctx.from.id}`;
}
function genCode(){
  const chars='ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let s=''; for(let i=0;i<6;i++) s+=chars[Math.floor(Math.random()*chars.length)];
  return s;
}
function getOrCreateCode(userId){
  const row=getCodeByUser.get(userId);
  if(row?.code) return row.code;
  while(true){
    const code=genCode();
    try{ insertCode.run(code,userId); return code; }catch{}
  }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---------- CALLBACK HIZ / STABİL ----------
bot.use(async (ctx,next)=>{ if(ctx.callbackQuery){ try{await ctx.answerCbQuery();}catch{} } return next(); });
function isStaleCallback(ctx,sec=20){ const ts=ctx.callbackQuery?.message?.date; return ts ? (Date.now()/1000 - ts) > sec : false; }
// YALNIZCA edit; başarısızsa sessizce geç (yeni mesaj YOK)
async function safeEdit(ctx, text, options) {
  try {
    const msg = ctx.callbackQuery?.message;
    if (msg) {
      await ctx.telegram.editMessageText(
        msg.chat.id,
        msg.message_id,
        undefined,
        text,
        options
      );
    } else {
      await ctx.editMessageText(text, options);
    }
  } catch (e) {
    const desc = String(e?.description || e?.message || e || '');
    if (desc.includes('message is not modified')) return;
    return;
  }
}

// ---------- CANLI YENİDEN DOĞRULAMA (istek bazlı) ----------
const RECHECK_WINDOW_SEC = 6*3600; // 6 saat
async function isMemberNow(userId){
  try{
    const m = await bot.telegram.getChatMember(process.env.CHANNEL_ID, userId);
    return ['member','administrator','creator'].includes(m.status);
  }catch{ return false; }
}
async function revalidateInvites(inviterId, maxToCheck=30){
  const now = Math.floor(Date.now()/1000);
  const rows = listReferred.all(inviterId);
  let checked = 0;
  for(const {referred_id} of rows){
    if(checked >= maxToCheck) break;
    const u = getUser.get(referred_id);
    const needsCheck = !u?.joined_checked_at || (now - (u.joined_checked_at||0)) > RECHECK_WINDOW_SEC;
    if(needsCheck){
      const ok = await isMemberNow(referred_id);
      if(ok) setJoined.run(now, referred_id);
      else   setLeft.run(now, referred_id);
      checked++;
      await sleep(80); // rate-limit'e saygı
    }
  }
}

// ---------- ARKA PLAN SÜPÜRGE (30 sn) ----------
const SWEEP_BATCH = parseInt(process.env.SWEEP_BATCH || '25', 10);
const SWEEP_INTERVAL_MS = parseInt(process.env.SWEEP_INTERVAL_MS || '30000', 10);
let SWEEP_RUNNING = false;

async function sweepMembershipOnce() {
  if (SWEEP_RUNNING) return;
  SWEEP_RUNNING = true;
  try {
    const now = Math.floor(Date.now() / 1000);
    const rows = listReferredForSweep.all(SWEEP_BATCH); // en eski kontrolden başla

    for (const row of rows) {
      const uid = row.uid;
      const ok = await isMemberNow(uid);
      if (ok) setJoined.run(now, uid);
      else    setLeft.run(now, uid);
      await sleep(80); // Telegram rate-limit
    }
  } catch (e) {
    console.error('sweepMembershipOnce error:', e);
  } finally {
    SWEEP_RUNNING = false;
  }
}
setInterval(() => {
  sweepMembershipOnce().catch(err => console.error('sweep interval error:', err));
}, SWEEP_INTERVAL_MS);

// ---------- ÖDÜL ----------
async function giveReward(ctx, userId){
  await ctx.telegram.sendMessage(userId,'🎉 Tebrikler! Görevleri tamamladın. Ödülün: KUPON-2025-XYZ');
}

// ---------- /start ----------
bot.start(async (ctx)=>{
  const text=ctx.message?.text||'';
  let ref=null;
  const p=text.split(' ');
  if(p[1]&&p[1].startsWith('ref_')){
    const r=parseInt(p[1].slice(4),10);
    if(!isNaN(r) && r!==ctx.from.id) ref=r;
  }
  ensureUser(ctx,ref);
  await ctx.reply(
`Merhaba ${ctx.from.first_name||''}! 👋
Aşağıdan seçim yap:

• 🧩 Görevler: Davet & Katılım
• 🎁 Bonuslar: Özel kampanyalar`,
    Markup.inlineKeyboard([
      [Markup.button.callback('🧩 Görevler','menu_tasks')],
      [Markup.button.callback('🎁 Bonuslar','menu_bonuses')],
      [Markup.button.callback('🛒 Market','menu_market')] // ← EKLENDİ
    ])
  );
});

// ---------- MENÜLER ----------
bot.action('menu_main', async (ctx)=>{
  if(isStaleCallback(ctx)) return ctx.reply('⏳ Menü yenilendi.',{
    reply_markup: Markup.inlineKeyboard([
      [Markup.button.callback('🧩 Görevler','menu_tasks')],
      [Markup.button.callback('🎁 Bonuslar','menu_bonuses')],
      [Markup.button.callback('🛒 Market','menu_market')] // ← EKLENDİ
    ]).reply_markup
  });

  await safeEdit(
    ctx,
    'Ana Menüye döndün. Ne yapmak istersin?',
    Markup.inlineKeyboard([
      [Markup.button.callback('🧩 Görevler','menu_tasks')],
      [Markup.button.callback('🎁 Bonuslar','menu_bonuses')],
      [Markup.button.callback('🛒 Market','menu_market')] // ← EKLENDİ
    ])
  );
});

bot.action('menu_tasks', async (ctx)=>{
  if(isStaleCallback(ctx)) return ctx.reply('⏳ Menü yenilendi.',{
    reply_markup: Markup.inlineKeyboard([
      [Markup.button.callback('👥 Davet Görevi','task_invite')],
      [Markup.button.callback('🔗 Kanala Katılma Görevi','task_join')],
      [Markup.button.callback('⬅️ Ana Menü','menu_main')]
    ]).reply_markup
  });
  await safeEdit(
    ctx,
    '🧩 Görevler\n\n1) 👥 Davet Görevi\n2) 🔗 Kanala Katılma Görevi\n\nBir görev seç:',
    Markup.inlineKeyboard([
      [Markup.button.callback('👥 Davet Görevi','task_invite')],
      [Markup.button.callback('🔗 Kanala Katılma Görevi','task_join')],
      [Markup.button.callback('⬅️ Ana Menü','menu_main')]
    ])
  );
});

bot.action('menu_bonuses', async (ctx)=>{
  if(isStaleCallback(ctx)) return ctx.reply('⏳ Menü yenilendi.',{
    reply_markup: Markup.inlineKeyboard([
      [Markup.button.callback('⬅️ Ana Menü','menu_main')]
    ]).reply_markup
  });
  await safeEdit(
    ctx,
    '🎁 Bonuslar\n\nBuraya özel kampanyalarını yazabilirsin.',
    Markup.inlineKeyboard([
      [Markup.button.callback('⬅️ Ana Menü','menu_main')]
    ])
  );
});

// ---------- DAVET GÖREVİ ----------
bot.action(['task_invite','refresh_invite'], async (ctx)=>{
  if(isStaleCallback(ctx))
    return ctx.reply('⏳ Görev ekranını yeniledim.', {
      reply_markup: Markup.inlineKeyboard([
        [Markup.button.callback('👥 Davet Görevi','task_invite')],
        [Markup.button.callback('🔗 Kanala Katılma Görevi','task_join')],
        [Markup.button.callback('⬅️ Ana Menü','menu_main')]
      ]).reply_markup
    });

  // Davetleri canlı doğrula
  await revalidateInvites(ctx.from.id);

  const invited = inviteCount(ctx.from.id);
  const link = myInviteLink(ctx);
  const code = getOrCreateCode(ctx.from.id);

  await safeEdit(
    ctx,
`👥 Davet Görevi

Hedef: 3 kişi davet et (davet ettiklerin botu /start etmeli veya "/kayit ${code}" yazmalı) ve kanala katılımını doğrulamalı.

🔗 Davet linkin:
${link}

🆔 Referans kodun:
${code}

Durumun: ${invited} / 3`,
    Markup.inlineKeyboard([
      [Markup.button.callback('🔄 Durumu Yenile','refresh_invite')],
      [Markup.button.callback('⬅️ Görevler','menu_tasks')]
    ])
  );
});

// ---------- /kayit KOD (tek seferlik ref kilidi) ----------
bot.command('kayit', async (ctx)=>{
  const parts=(ctx.message.text||'').trim().split(/\s+/);
  if(parts.length<2){
    const myCode=getOrCreateCode(ctx.from.id);
    return ctx.reply(`Kullanım: /kayit <KOD>\nSenin kodun: ${myCode}\nArkadaşın bu komutu kendi kodunla yazmalı.`);
  }
  const code=parts[1].toUpperCase();
  const info=getCodeInfo.get(code);
  if(!info) return ctx.reply('❌ Geçersiz kod. Lütfen kodu kontrol et.');

  const referrerId=info.referrer_id, me=ctx.from.id;
  if(referrerId===me) return ctx.reply('❌ Kendi kodunla kayıt olamazsın.');

  ensureUser(ctx,null); // kullanıcıyı garantiye al (ref değiştirmiyoruz)
  const u = getUser.get(me);
  const existingRefRow = getReferralOfUser.get(me);

  // Zaten bir ref kilidi varsa → değiştirilemez
  if ((u?.referrer_id && u.referrer_id !== referrerId) ||
      (existingRefRow?.referrer_id && existingRefRow.referrer_id !== referrerId)) {
    return ctx.reply('⛔ Bu hesap zaten bir davetçi ile kayıtlı. Referans değiştirilemez.');
  }

  // Aynı referrer ile tekrar deniyorsa bilgilendir
  if ((u?.referrer_id && u.referrer_id === referrerId) ||
      (existingRefRow?.referrer_id === referrerId)) {
    return ctx.reply('ℹ️ Zaten bu davetçiyle kayıtlı görünüyorsun.');
  }

  // Hiç ref yoksa → tek seferlik kilitle
  try{
    setReferrerIfNull.run(referrerId, me); // users.referrer_id sadece boşsa set
    insertReferral.run(referrerId, me);    // referrals'a ilk ve tek satır
    await ctx.reply('✅ Kayıt tamam! Şimdi kanala katılıp "Üyeliği Kontrol Et"e bas; davetçine sayılacak.');
  }catch{
    await ctx.reply('ℹ️ Zaten bir davetçi ile kayıtlı görünüyorsun.');
  }
});

// ---------- KANALA KATIL GÖREVİ ----------
bot.action('task_join', async (ctx)=>{
  if(isStaleCallback(ctx)) return ctx.reply('⏳ Görev ekranını yeniledim.', {
    reply_markup: Markup.inlineKeyboard([
      [Markup.button.callback('👥 Davet Görevi','task_invite')],
      [Markup.button.callback('🔗 Kanala Katılma Görevi','task_join')],
      [Markup.button.callback('⬅️ Ana Menü','menu_main')]
    ]).reply_markup
  });
  const u=getUser.get(ctx.from.id)||{joined_channel:0};
  await safeEdit(
    ctx,
`🔗 Kanala Katılma Görevi

Botun doğrulayabilmesi için kanala katıl ve aşağıdan kontrol et.
Durum: ${u.joined_channel?'✅ Doğrulandı':'❌ Bekleniyor'}`,
    Markup.inlineKeyboard([
      [Markup.button.url('🔗 Kanala Git',`https://t.me/${String(process.env.CHANNEL_ID).replace('@','')}`)],
      [Markup.button.callback('✅ Üyeliği Kontrol Et','check_join')],
      [Markup.button.callback('⬅️ Görevler','menu_tasks')]
    ])
  );
});

// Doğrulama (kendi üyeliği)
bot.action('check_join', async (ctx)=>{
  if(isStaleCallback(ctx)) return ctx.reply('⏳ Görev ekranını yeniledim.', {
    reply_markup: Markup.inlineKeyboard([
      [Markup.button.callback('🔗 Kanala Katılma Görevi','task_join')]
    ]).reply_markup
  });
  try{
    const ok = await isMemberNow(ctx.from.id);
    const now = Math.floor(Date.now()/1000);
    if(ok){ setJoined.run(now, ctx.from.id); await ctx.reply('✅ Kanal üyeliği doğrulandı!'); }
    else   { setLeft.run(now, ctx.from.id);   await ctx.reply('🚫 Kanala katılmamışsın.'); }
  }catch{ await ctx.reply('❗ Doğrulama yapılamadı. Bot kanalda admin mi?'); }
});

// ---------- GENEL DURUM & ÖDÜL ----------
bot.action('status', async (ctx)=>{
  if(isStaleCallback(ctx)) return ctx.reply('⏳ Menü yenilendi.', {
    reply_markup: Markup.inlineKeyboard([
      [Markup.button.callback('🧩 Görevler','menu_tasks')],
      [Markup.button.callback('🎁 Bonuslar','menu_bonuses')],
      [Markup.button.callback('🛒 Market','menu_market')] // ← EKLENDİ (burada da göstermek istersen)
    ]).reply_markup
  });

  await revalidateInvites(ctx.from.id);

  const u=getUser.get(ctx.from.id)||{joined_channel:0,rewarded:0};
  const invited=inviteCount(ctx.from.id);
  const done=u.joined_channel && invited>=3;

  if(done && !u.rewarded){ await giveReward(ctx, ctx.from.id); setRewarded.run(ctx.from.id); }

  await safeEdit(
    ctx,
`📊 Genel Durum:
• Kanala katılım: ${u.joined_channel?'✅':'❌'}
• Davet sayısı: ${invited} / 3
• Ödül: ${(done||u.rewarded)?'🎁 Verildi':'—'}`,
    Markup.inlineKeyboard([
      [Markup.button.callback('⬅️ Ana Menü','menu_main')]
    ])
  );
});

setupAdmin(bot, db, { safeEdit, isStaleCallback, revalidateInvites });
setupMarket(bot, db);

// ---------- ERROR ----------
bot.catch(err=>console.error('Bot error:',err));

// ---------- LAUNCH ----------
(async()=>{
  await bot.launch();
  const me=await bot.telegram.getMe();
  console.log('Bot started ✅ @'+me.username);
})();
process.once('SIGINT',()=>bot.stop('SIGINT'));
process.once('SIGTERM',()=>bot.stop('SIGTERM'));
