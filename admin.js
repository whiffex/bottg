// admin.js
const fs = require('fs');
const path = require('path');
const { Markup } = require('telegraf');

/* ---------- küçük yardımcılar ---------- */
function pad(str, len) {
  str = String(str ?? '');
  if (str.length > len) return str.slice(0, len - 1) + '…';
  return str + ' '.repeat(len - str.length);
}
function csvEscape(v) {
  if (v == null) return '';
  const s = String(v);
  if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}
function toCSV(rows) {
  const header = ['user_id','username','invites_verified','invites_total','joined_channel','rewarded'];
  const lines = [header.join(',')];
  for (const r of rows) {
    lines.push([
      csvEscape(r.user_id),
      csvEscape(r.username || ''),
      csvEscape(r.invites_verified || 0),
      csvEscape(r.invites_total || 0),
      csvEscape(r.joined_channel || 0),
      csvEscape(r.rewarded || 0),
    ].join(','));
  }
  return lines.join('\n');
}
function tablePreview(rows, limit=20) {
  const head = [
    pad('#',3),
    pad('Kullanıcı',18),
    pad('UserID',12),
    pad('Doğr.',6),
    pad('Toplam',6),
    pad('Join',4),
    pad('Ödül',4),
  ].join('  ');
  const sep = '-'.repeat(head.length);

  const lines = [head, sep];
  rows.slice(0, limit).forEach((r, i) => {
    lines.push([
      pad(i+1,3),
      pad(r.username ? '@'+r.username : '(yok)',18),
      pad(r.user_id,12),
      pad(r.invites_verified || 0,6),
      pad(r.invites_total || 0,6),
      pad(r.joined_channel ? '✅' : '—',4),
      pad(r.rewarded ? '🎁' : '—',4),
    ].join('  '));
  });
  if (rows.length > limit) lines.push(`… toplam ${rows.length} satır`);
  return '```\n' + lines.join('\n') + '\n```';
}

/* ---------- ana kurulum ---------- */
function setupAdmin(bot, db, { safeEdit, isStaleCallback, revalidateInvites }) {
  const ADMIN_ID = String(process.env.ADMIN_ID || '');

  // Özet sorguları
  const listUsersWithCounts = db.prepare(`
    SELECT
      u.user_id,
      COALESCE(u.username, '') AS username,
      SUM(CASE WHEN u2.joined_channel = 1 THEN 1 ELSE 0 END) AS invites_verified,
      COUNT(r.referred_id) AS invites_total,
      COALESCE(u.joined_channel,0) AS joined_channel,
      COALESCE(u.rewarded,0) AS rewarded
    FROM users u
    LEFT JOIN referrals r ON r.referrer_id = u.user_id
    LEFT JOIN users u2 ON u2.user_id = r.referred_id
    GROUP BY u.user_id
    ORDER BY invites_verified DESC, invites_total DESC, u.user_id ASC
  `);
  const listRewarded  = db.prepare('SELECT user_id, username FROM users WHERE rewarded=1');
  const listReferrers = db.prepare('SELECT DISTINCT referrer_id FROM referrals WHERE referrer_id IS NOT NULL');

  // Satın alma geçmişleri
  const qRecentPurchases = db.prepare(`
    SELECT p.id, p.user_id, u.username, p.created_at, m.title, p.cost
    FROM purchases p
    JOIN users u ON u.user_id = p.user_id
    JOIN market_items m ON m.id = p.item_id
    ORDER BY p.id DESC
    LIMIT 50
  `);
  const qUserPurchases = db.prepare(`
    SELECT p.id, p.user_id, u.username, p.created_at, m.title, p.cost
    FROM purchases p
    JOIN users u ON u.user_id = p.user_id
    JOIN market_items m ON m.id = p.item_id
    WHERE p.user_id = ?
    ORDER BY p.id DESC
    LIMIT 50
  `);

  // Bekleyen talepler
  const qListPending = db.prepare(`
    SELECT r.id, r.user_id, r.item_id, r.created_at, u.username,
           m.title, m.cost, m.stock
    FROM purchase_requests r
    JOIN users u ON u.user_id = r.user_id
    JOIN market_items m ON m.id = r.item_id
    WHERE r.status='pending'
    ORDER BY r.id ASC
    LIMIT 50
  `);

  // adjustments (bakiye ekleme)
  db.exec(`
    CREATE TABLE IF NOT EXISTS adjustments(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      amount INTEGER NOT NULL,
      reason TEXT,
      created_at INTEGER NOT NULL
    );
  `);
  const addAdjustment = db.prepare('INSERT INTO adjustments (user_id, amount, reason, created_at) VALUES (?,?,?,?)');

  // kullanıcı bulma yardımcıları
  const getUserById = db.prepare('SELECT user_id, username FROM users WHERE user_id=?');
  const getUserByUsername = db.prepare('SELECT user_id, username FROM users WHERE LOWER(username)=LOWER(?)');

  function normalizeUsername(s) {
    return String(s || '').replace(/^@+/, '');
  }
  function isNumeric(s) {
    return /^\d+$/.test(String(s || '').trim());
  }
  /** username veya id alır; dönen {user_id, username} | null
   *  - numeric ise: users tablosunda yoksa bile user_id olarak kabul eder (bakiye ekleme gibi durumlarda isteyen böyle kullanabilir)
   *  - username ise: users tablosunda varsa döner, yoksa null
   */
  function resolveUserToken(token) {
    const t = String(token || '').trim();
    if (!t) return null;
    if (isNumeric(t)) {
      const nid = Number(t);
      const row = getUserById.get(nid);
      return row || { user_id: nid, username: null };
    } else {
      const uname = normalizeUsername(t);
      const row = getUserByUsername.get(uname);
      return row || null;
    }
  }

  // basit admin state
  const adminState = new Map(); // key: adminId, val: { mode: 'await_add_balance' | 'await_purchase_uid' }

  /* ---------- /adminpanel ---------- */
  bot.command('adminpanel', async (ctx) => {
    if (!ADMIN_ID) return ctx.reply('❗ ADMIN_ID .env dosyasında tanımlı değil.');
    if (String(ctx.from.id) !== ADMIN_ID) return ctx.reply('🚫 Bu komut sadece yöneticiler içindir.');

    await ctx.reply(
      '🛠️ *Admin Paneli*\n\nHoş geldin 👑\nBir seçenek seç:',
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('📄 Üye Listesi (CSV + Özet)', 'admin_list')],
          [Markup.button.callback('🔍 Aktif Davetleri Yeniden Kontrol Et', 'admin_revalidate')],
          [Markup.button.callback('📝 Satın Alma Talepleri', 'admin_requests')],
          [Markup.button.callback('🧾 Satın Alma Geçmişi (Son 50)', 'admin_purchases_recent')],
          [Markup.button.callback('🔎 Kullanıcı Satın Alım Ara', 'admin_purchases_user')],
          [Markup.button.callback('➕ Bakiye Ekle', 'admin_add_balance')],
          [Markup.button.callback('🚪 Çık', 'admin_exit')]
        ])
      }
    );
  });

  /* ---------- Üye listesi ---------- */
  bot.action('admin_list', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_ID) return;
    try { await ctx.answerCbQuery('📦 CSV hazırlanıyor…'); } catch {}

    const rows = listUsersWithCounts.all();
    const preview = tablePreview(rows, 20);
    await ctx.reply('📊 Üye & Davet Özeti (ilk 20):\n' + preview, { parse_mode: 'Markdown' });

    const csv = toCSV(rows);
    const filename = `members_${Date.now()}.csv`;
    await ctx.replyWithDocument(
      { source: Buffer.from(csv, 'utf8'), filename },
      { caption: '📄 Tüm liste CSV olarak eklidir.' }
    );
  });

  /* ---------- Davet revalidate ---------- */
  bot.action('admin_revalidate', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_ID) return;
    try { await ctx.answerCbQuery('🔄 Doğrulama başlatıldı'); } catch {}

    const refs = listReferrers.all().map(r => r.referrer_id).filter(Boolean);
    for (const rid of refs) {
      await revalidateInvites(rid, 50);
      await new Promise(r => setTimeout(r, 200));
    }
    await ctx.reply('✅ Yeniden doğrulama tamamlandı.');
  });

  /* ---------- Bekleyen talepler ---------- */
  bot.action('admin_requests', async (ctx)=>{
    if (String(ctx.from.id) !== ADMIN_ID) return;
    try { await ctx.answerCbQuery('Talepler yükleniyor…'); } catch {}

    const rows = qListPending.all();
    if (rows.length === 0) return ctx.reply('📝 Bekleyen talep yok.');

    let txt = '📝 *Bekleyen Satın Alma Talepleri*\n\n';
    for (const r of rows) {
      const when = new Date(r.created_at*1000).toLocaleString('tr-TR');
      txt += `#${r.id} • ${r.title} • ${r.cost} davet • ${r.username ? '@'+r.username : r.user_id} • ${when}\n`;
    }

    await ctx.reply(
      txt,
      {
        parse_mode:'Markdown',
        ...Markup.inlineKeyboard(
          rows.map(r => [
            Markup.button.callback(`✅ Onayla #${r.id}`, `reqappr_${r.id}`),
            Markup.button.callback(`❌ Reddet #${r.id}`, `reqrej_${r.id}`)
          ]).concat([[Markup.button.callback('⬅️ Admin Menüsü','admin_exit')]])
        )
      }
    );
  });

  /* ---------- Satın alma geçmişleri ---------- */
  bot.action('admin_purchases_recent', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_ID) return;
    try { await ctx.answerCbQuery('Son satın alımlar getiriliyor…'); } catch {}

    const rows = qRecentPurchases.all();
    if (rows.length === 0) return ctx.reply('🧾 Kayıt yok.');

    let txt = '🧾 *Son 50 Satın Alım*\n\n';
    for (const r of rows) {
      const when = new Date(r.created_at*1000).toLocaleString('tr-TR');
      txt += `#${r.id} • ${r.title} • ${r.cost} davet • ${r.username ? '@'+r.username : r.user_id} • ${when}\n`;
    }
    await ctx.reply(txt, { parse_mode:'Markdown' });
  });

  // Kullanıcıya göre satın alım arama (id veya @kullanıcı)
  bot.action('admin_purchases_user', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_ID) return;
    try { await ctx.answerCbQuery(); } catch {}
    adminState.set(ADMIN_ID, { mode: 'await_purchase_uid' });
    await ctx.reply('🔎 *Kullanıcı Satın Alım Ara*\n\nLütfen `user_id` **veya** `@kullanıcıadı` yazın.', { parse_mode:'Markdown' });
  });

  /* ---------- ➕ Bakiye ekle akışı ---------- */
  bot.action('admin_add_balance', async (ctx)=>{
    if (String(ctx.from.id) !== ADMIN_ID) return;
    try { await ctx.answerCbQuery(); } catch {}
    adminState.set(ADMIN_ID, { mode: 'await_add_balance' });
    await ctx.reply(
      '➕ *Bakiye Ekle*\n\nLütfen şu formatta cevap ver:\n`user_id|@kullanıcı miktar [sebep...]`\n\nÖrn: `@whiffexx 2 Promosyon`  veya  `123456789 2 Özel`',
      { parse_mode:'Markdown' }
    );
  });

  /* ---------- Admin text input yakalama ---------- */
  bot.on('text', async (ctx)=>{
    // sadece admin ve bekleyen state varsa ele al
    if (String(ctx.from.id) !== ADMIN_ID) return;
    const st = adminState.get(ADMIN_ID);
    if (!st) return;

    // Bakiye ekleme: "token amount [reason...]"
    if (st.mode === 'await_add_balance') {
      const raw = (ctx.message.text || '').trim();
      const parts = raw.split(/\s+/);
      if (parts.length < 2) {
        return ctx.reply('Hatalı format. Örn: `@kullanici 2 Promosyon`', { parse_mode:'Markdown' });
      }
      const token = parts[0];                 // id veya @username
      const amt = Number(parts[1]);
      if (!Number.isFinite(amt)) {
        return ctx.reply('Miktar sayısal olmalı. Tekrar dene.');
      }
      const user = resolveUserToken(token);
      if (!user) {
        return ctx.reply('Bu kullanıcı adı veritabanında yok. Kişi botu en az bir kez başlatmış olmalı veya user_id kullanın.');
      }
      const uid = user.user_id;
      const reason = parts.slice(2).join(' ') || null;
      const now = Math.floor(Date.now()/1000);

      try {
        addAdjustment.run(uid, amt, reason, now);
        adminState.delete(ADMIN_ID);
        await ctx.reply(
          `✅ ${user.username ? '@'+user.username : uid} için *${amt}* davet bakiyesi eklendi.${reason ? `\nNot: ${reason}` : ''}`,
          { parse_mode:'Markdown' }
        );
        try {
          await bot.telegram.sendMessage(
            uid,
            `💠 Hesabına *${amt}* davet bakiyesi eklendi.${reason ? `\nNot: ${reason}` : ''}`,
            { parse_mode:'Markdown' }
          );
        } catch (_) {}
      } catch (e) {
        console.error('addAdjustment error', e);
        await ctx.reply('❌ Kayıt sırasında hata oluştu.');
      }
      return;
    }

    // Kullanıcı satın alım arama: "token"
    if (st.mode === 'await_purchase_uid') {
      const raw = (ctx.message.text || '').trim();
      const user = resolveUserToken(raw);
      if (!user) {
        return ctx.reply('Kullanıcı bulunamadı. `user_id` ya da veritabanında kayıtlı bir `@kullanıcıadı` girin.', { parse_mode:'Markdown' });
      }

      adminState.delete(ADMIN_ID);

      const rows = qUserPurchases.all(user.user_id);
      if (rows.length === 0) {
        return ctx.reply(`🧾 Kullanıcı (${user.username ? '@'+user.username : user.user_id}) için kayıt bulunamadı.`);
      }

      let txt = `🧾 *Kullanıcı Satın Alımları* — ${rows[0].username ? '@'+rows[0].username : user.user_id}\n\n`;
      for (const r of rows) {
        const when = new Date(r.created_at*1000).toLocaleString('tr-TR');
        txt += `#${r.id} • ${r.title} • ${r.cost} davet • ${when}\n`;
      }
      await ctx.reply(txt, { parse_mode:'Markdown' });
      return;
    }
  });



  /* ---------- Panelden çık ---------- */
  bot.action('admin_exit', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_ID) return;
    try { await ctx.answerCbQuery('👋'); } catch {}
    await safeEdit(ctx, 'Admin paneli kapatıldı.', Markup.inlineKeyboard([]));
  });
}

module.exports = { setupAdmin };
