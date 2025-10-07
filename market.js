// market.js
// Menüdeki "🛒 Market" butonuna uyumlu; talep bazlı satın alma akışı.
// .env: ADMIN_ID zorunlu (onay için DM atılır). İsteğe bağlı REQUEST_ID (kanal/grup).

const { Markup } = require('telegraf');

function setupMarket(bot, db) {
  /* ====================== SCHEMA ====================== */
  db.exec(`
    CREATE TABLE IF NOT EXISTS market_items(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      cost INTEGER NOT NULL,      -- kaç doğrulanmış davet
      stock INTEGER,              -- NULL = sınırsız
      active INTEGER DEFAULT 1,
      payload TEXT                -- örn: "KUPON-{{RANDOM6}}"
    );
    CREATE TABLE IF NOT EXISTS purchases(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      item_id INTEGER NOT NULL,
      cost INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS purchase_requests(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      item_id INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', -- pending/approved/rejected
      created_at INTEGER NOT NULL,
      decided_at INTEGER,
      admin_id INTEGER,
      note TEXT
    );
    /* Manuel bakiye düzeltmeleri (admin ekler) */
    CREATE TABLE IF NOT EXISTS adjustments(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      amount INTEGER NOT NULL,     -- +ekleme / -düşme
      reason TEXT,
      created_at INTEGER NOT NULL
    );
  `);

  // İlk kurulum seed
  const cnt = db.prepare('SELECT COUNT(*) c FROM market_items').get().c || 0;
  if (cnt === 0) {
    const seed = db.prepare('INSERT INTO market_items (title, cost, stock, active, payload) VALUES (?,?,?,?,?)');
    seed.run('🎟️ %45 Yatırım Bonusu', 5, null, 1, 'YAT1');
    seed.run('🎟️ %35 Yatırım Bonusu', 3, null, 1, 'YAT2');
    seed.run('⭐ %40 Kayıp Bonusu', 3, 100, 1, 'LOSEAVANS1');
    seed.run('🎫 %30 Kayıp Bonusu', 2, 20, 1, 'LOSEAVANS2');
    console.log('🛒 Market seed edildi.');
  }

  /* ====================== QUERIES ====================== */
  const listActiveItems  = db.prepare('SELECT * FROM market_items WHERE active=1 ORDER BY cost ASC, id ASC');
  const getItemActive    = db.prepare('SELECT * FROM market_items WHERE id=? AND active=1');
  const getItemById      = db.prepare('SELECT * FROM market_items WHERE id=?');
  const decStock         = db.prepare('UPDATE market_items SET stock=stock-1 WHERE id=? AND stock IS NOT NULL AND stock>0');

  const addPurchase      = db.prepare('INSERT INTO purchases (user_id,item_id,cost,created_at) VALUES (?,?,?,?)');
  const listPurchases    = db.prepare(`
    SELECT p.id, p.created_at, m.title, p.cost, m.payload
    FROM purchases p
    JOIN market_items m ON m.id = p.item_id
    WHERE p.user_id = ?
    ORDER BY p.id DESC
    LIMIT 15
  `);
  const sumSpentApproved = db.prepare('SELECT COALESCE(SUM(cost),0) AS spent FROM purchases WHERE user_id=?');

  const insertRequest      = db.prepare('INSERT INTO purchase_requests (user_id,item_id,created_at) VALUES (?,?,?)');
  const getRequestById     = db.prepare('SELECT * FROM purchase_requests WHERE id=?');
  const setReqApproved     = db.prepare("UPDATE purchase_requests SET status='approved', decided_at=?, admin_id=?, note=? WHERE id=? AND status='pending'");
  const setReqRejected     = db.prepare("UPDATE purchase_requests SET status='rejected', decided_at=?, admin_id=?, note=? WHERE id=? AND status='pending'");
  const listMyRequests     = db.prepare(`
    SELECT r.id, r.status, r.created_at, m.title, m.cost
    FROM purchase_requests r
    JOIN market_items m ON m.id = r.item_id
    WHERE r.user_id = ?
    ORDER BY r.id DESC
    LIMIT 15
  `);
  // ❗ Kullanıcı başına aktif (pending) talep sayısı
  const countPendingByUser = db.prepare("SELECT COUNT(*) AS c FROM purchase_requests WHERE user_id=? AND status='pending'");

  // Adjustments
  const sumAdjustments   = db.prepare('SELECT COALESCE(SUM(amount),0) AS s FROM adjustments WHERE user_id=?');

  // Davet sayıları
  const countRefVerified = db.prepare(`
    SELECT COUNT(*) AS c
    FROM referrals r
    JOIN users u ON u.user_id = r.referred_id
    WHERE r.referrer_id = ? AND u.joined_channel = 1
  `);
  const countRefUnver = db.prepare(`
    SELECT COUNT(*) AS c
    FROM referrals r
    JOIN users u ON u.user_id = r.referred_id
    WHERE r.referrer_id = ? AND COALESCE(u.joined_channel,0) = 0
  `);

  /* ====================== HELPERS ====================== */
  function verifyCount(uid){ return countRefVerified.get(uid)?.c || 0; }
  function unverifyCount(uid){ return countRefUnver.get(uid)?.c || 0; }
  function spent(uid){ return sumSpentApproved.get(uid)?.spent || 0; }
  function adj(uid){ return sumAdjustments.get(uid)?.s || 0; }
  function balance(uid){
    const b = verifyCount(uid) - spent(uid) + adj(uid);
    return b > 0 ? b : 0;
  }

  function genCode(len = 6) {
    const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    let s = '';
    for (let i = 0; i < len; i++) s += chars[Math.floor(Math.random() * chars.length)];
    return s;
  }
  function realizePayload(payload) {
    if (!payload) return '';
    return payload.replace(/\{\{RANDOM6\}\}/g, genCode(6));
  }
  async function safeEdit(ctx, text, options) {
    try {
      const msg = ctx.callbackQuery?.message;
      if (msg) {
        await ctx.telegram.editMessageText(msg.chat.id, msg.message_id, undefined, text, options);
      } else {
        await ctx.editMessageText(text, options);
      }
    } catch (e) {
      const d = String(e?.description || e?.message || e || '');
      if (d.includes('message is not modified')) return;
    }
  }
  function itemsKeyboard(items) {
    const rows = items.map(i => [
      Markup.button.callback(`💠 ${i.title} — ${i.cost} davet${i.stock == null ? '' : ' · stok:' + i.stock}`, `market_${i.id}`)
    ]);
    rows.push([Markup.button.callback('📦 Satın Alımlarım','my_orders')]);
    rows.push([Markup.button.callback('⬅️ Ana Menü','menu_main')]);
    return Markup.inlineKeyboard(rows);
  }
  function adminOnly(ctx){ return String(ctx.from.id) === String(process.env.ADMIN_ID); }

  // === Bildirim hedefi (REQUEST_ID varsa kanal/grup, yoksa ADMIN_ID DM) ===
  function getRequestTarget() {
    const target = process.env.REQUEST_ID || process.env.ADMIN_ID;
    if (!target) return null;
    const n = Number(target);
    return Number.isFinite(n) ? n : target; // -100... numeric id ise number; @kanal ise string
  }

  // === Talep bildirimi: Kanal varsa butonsuz, yoksa admin DM (butonlu) ===
  async function notifyRequest(bot, ctx, item, reqId) {
    const target = getRequestTarget();
    if (!target) return;

    const msg =
      `🆕 *Yeni Satın Alma Talebi*\n\n` +
      `Talep No: #${reqId}\n` +
      `Kullanıcı: ${ctx.from.username ? '@'+ctx.from.username : ctx.from.id}\n` +
      `Ürün: *${item.title}*\n` +
      `Fiyat: *${item.cost}* davet`;

    const isAdminDM = !process.env.REQUEST_ID && !!process.env.ADMIN_ID;

    try {
      if (isAdminDM) {
        await bot.telegram.sendMessage(
          target,
          msg,
          {
            parse_mode: 'Markdown',
            ...Markup.inlineKeyboard([
              [Markup.button.callback('✅ Onayla', `reqappr_${reqId}`),
               Markup.button.callback('❌ Reddet', `reqrej_${reqId}`)]
            ])
          }
        );
      } else {
        await bot.telegram.sendMessage(target, msg, { parse_mode: 'Markdown' });
      }
    } catch (e) {
      console.error('notifyRequest fail:', e);
    }
  }

  /* ====================== MARKET HOME ====================== */
  async function renderMarketHome(ctx, asEdit=false){
    const items = listActiveItems.all();
    const v = verifyCount(ctx.from.id);
    const u = unverifyCount(ctx.from.id);
    const bal = balance(ctx.from.id);

    const last = listPurchases.all(ctx.from.id);
    const recent = last.slice(0,5);
    let history = recent.length ? '\n📜 *Son Satın Alımların:*\n' : '';
    for (const o of recent) {
      const dt = new Date(o.created_at * 1000).toLocaleString('tr-TR');
      history += `• ${o.title} — ${o.cost} davet (${dt})\n`;
    }

    const text = `🛒 *Market*
• Doğrulanmış Davet: *${v}*
• Doğrulanmamış Davet: *${u}*
• Bakiye: *${bal}* davet
${history}`;

    const opt = { parse_mode:'Markdown', ...itemsKeyboard(items) };
    if (asEdit) return safeEdit(ctx, text, opt);
    return ctx.reply(text, opt);
  }

  bot.action('menu_market', async (ctx) => { await renderMarketHome(ctx, true); });
  bot.command('market', async (ctx) => { await renderMarketHome(ctx, false); });

  /* ====================== ITEM DETAIL ====================== */
  bot.action(/market_(\d+)/, async (ctx) => {
    const id = Number(ctx.match[1]);
    const item = getItemActive.get(id);
    if (!item) return ctx.answerCbQuery('Ürün aktif değil.', { show_alert: true });

    const v = verifyCount(ctx.from.id);
    const bal = balance(ctx.from.id);
    const stockTxt = (item.stock == null) ? 'Sınırsız' : (item.stock > 0 ? String(item.stock) : 'Tükendi');

    await safeEdit(
      ctx,
      `🛒 *${item.title}*
• Fiyat: *${item.cost}* davet
• Stok: *${stockTxt}*
• Doğrulanmış davetin: *${v}*
• Bakiye: *${bal}* davet

Satın alma *talebi* oluşturulur. Onaylanınca bakiyeden düşer ve ödül gönderilir.`,
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('📝 Satın Alma Talebi', `req_${item.id}`)],
          [Markup.button.callback('⬅️ Market','menu_market')]
        ])
      }
    );
  });

  /* ====================== REQUEST CREATE ====================== */
  bot.action(/req_(\d+)/, async (ctx) => {
    const id = Number(ctx.match[1]);
    const item = getItemActive.get(id);
    if (!item) return ctx.answerCbQuery('Ürün aktif değil.', { show_alert: true });

    // ❗ Aynı anda 1'den fazla aktif talebe izin verme
    const pending = countPendingByUser.get(ctx.from.id)?.c || 0;
    if (pending > 0) {
      return ctx.answerCbQuery('Zaten bekleyen bir talebin var. Önce o sonuçlansın.', { show_alert: true });
    }

    const bal = balance(ctx.from.id);
    if (bal < item.cost) {
      return ctx.answerCbQuery('Bakiyen yetersiz. Önce daha fazla doğrulanmış davet kazanmalısın.', { show_alert: true });
    }
    if (item.stock !== null && item.stock <= 0) {
      return ctx.answerCbQuery('Stok tükendi.', { show_alert: true });
    }

    const now = Math.floor(Date.now()/1000);
    const res = insertRequest.run(ctx.from.id, item.id, now);
    const reqId = res.lastInsertRowid;

    await ctx.answerCbQuery('Talebin oluşturuldu ✅', { show_alert: true });
    await ctx.reply(
      `📨 *Talebin Alındı!*\n\nÜrün: *${item.title}*\nFiyat: *${item.cost}* davet\nDurum: *Onay Bekliyor*\n\nTalep No: #${reqId}`,
      { parse_mode: 'Markdown' }
    );

    // 🔔 Admin/kanal bildirimi
    await notifyRequest(bot, ctx, item, reqId);
  });

  /* ====================== ADMIN: APPROVE / REJECT ====================== */
  const txApprove = db.transaction((reqId, adminId) => {
    const req = getRequestById.get(reqId);
    if (!req || req.status !== 'pending') return { ok:false, reason:'Talep yok veya beklemede değil.' };

    const item = getItemById.get(req.item_id);
    if (!item || item.active !== 1) return { ok:false, reason:'Ürün mevcut değil/aktif değil.' };
    if (item.stock !== null && item.stock <= 0) return { ok:false, reason:'Stok tükendi.' };

    if (item.stock !== null) {
      const r = decStock.run(item.id);
      if (r.changes === 0) return { ok:false, reason:'Stok tükendi.' };
    }

    const now = Math.floor(Date.now()/1000);
    addPurchase.run(req.user_id, req.item_id, item.cost, now);
    setReqApproved.run(now, adminId, null, reqId);

    const coupon = realizePayload(item.payload || '');
    return { ok:true, req, item, coupon };
  });

  bot.action(/reqappr_(\d+)/, async (ctx) => {
    if (!adminOnly(ctx)) return ctx.answerCbQuery('Yetkisiz.', { show_alert: true });
    const reqId = Number(ctx.match[1]);
    const result = txApprove(reqId, ctx.from.id);
    if (!result.ok) return ctx.answerCbQuery(result.reason, { show_alert: true });

    const { req, item, coupon } = result;

    try {
      if (coupon) {
        await bot.telegram.sendMessage(
          req.user_id,
          `🎉 *Satın alma onaylandı!*\n\nÜrün: *${item.title}*\nKod/Payload: \`${coupon}\``,
          { parse_mode: 'Markdown' }
        );
      } else {
        await bot.telegram.sendMessage(
          req.user_id,
          `🎉 *Satın alma onaylandı!*\n\nÜrün: *${item.title}*`,
          { parse_mode: 'Markdown' }
        );
      }
    } catch (e) { console.error('User DM fail:', e); }

    await ctx.answerCbQuery('Onaylandı ✅', { show_alert: true });
    await ctx.editMessageReplyMarkup(Markup.inlineKeyboard([]).reply_markup).catch(()=>{});
    await ctx.reply(`✅ Talep #${reqId} onaylandı. Ürün: ${item.title}`);
  });

  bot.action(/reqrej_(\d+)/, async (ctx) => {
    if (!adminOnly(ctx)) return ctx.answerCbQuery('Yetkisiz.', { show_alert: true });
    const reqId = Number(ctx.match[1]);
    const req = getRequestById.get(reqId);
    if (!req || req.status !== 'pending') return ctx.answerCbQuery('Talep yok veya beklemede değil.', { show_alert: true });

    const now = Math.floor(Date.now()/1000);
    setReqRejected.run(now, ctx.from.id, null, reqId);

    try {
      await bot.telegram.sendMessage(
        req.user_id,
        `❌ *Satın alma talebin reddedildi.*\n\nTalep No: #${reqId}`,
        { parse_mode: 'Markdown' }
      );
    } catch (e) { console.error('User DM fail:', e); }

    await ctx.answerCbQuery('Reddedildi ❌', { show_alert: true });
    await ctx.editMessageReplyMarkup(Markup.inlineKeyboard([]).reply_markup).catch(()=>{});
    await ctx.reply(`❌ Talep #${reqId} reddedildi.`);
  });

  /* ====================== ORDERS & REQUESTS VIEW ====================== */
  bot.action('my_orders', async (ctx) => {
    const v = verifyCount(ctx.from.id);
    const u = unverifyCount(ctx.from.id);
    const bal = balance(ctx.from.id);
    const reqs = listMyRequests.all(ctx.from.id);
    const orders = listPurchases.all(ctx.from.id);

    let txt = `📦 *Hesabım*\n• Doğrulanmış: *${v}*\n• Doğrulanmamış: *${u}*\n• Bakiye: *${bal}* davet\n\n`;

    txt += `🗂️ *Bekleyen/Geçmiş Talepler*\n`;
    if (reqs.length === 0) txt += '— (Talep yok)\n';
    else {
      for (const r of reqs.slice(0,10)) {
        const dt = new Date(r.created_at * 1000).toLocaleString('tr-TR');
        const st = r.status === 'pending' ? '⏳ Bekliyor' : (r.status === 'approved' ? '✅ Onaylı' : '❌ Reddedildi');
        txt += `• #${r.id} — ${r.title} (${r.cost}) — ${st} — ${dt}\n`;
      }
    }

    txt += `\n🧾 *Onaylanmış Satın Alımlar*\n`;
    if (orders.length === 0) txt += '— (Kayıt yok)\n';
    else {
      for (const o of orders.slice(0,10)) {
        const dt = new Date(o.created_at * 1000).toLocaleString('tr-TR');
        txt += `• ${o.title} — ${o.cost} davet — ${dt}\n`;
      }
    }

    await safeEdit(ctx, txt, {
      parse_mode:'Markdown',
      ...Markup.inlineKeyboard([[Markup.button.callback('⬅️ Market','menu_market')]])
    });
  });
}

module.exports = { setupMarket };
