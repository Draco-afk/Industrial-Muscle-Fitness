// บัตรเหมาจ่าย — ซื้อเป็นจำนวนครั้ง ใช้ได้จนกว่าจะหมด ไม่มีวันหมดอายุ
//
// Two collections:
//   punchPackages/{auto}  what the owner sells: { name, visits, price, status }
//   punchCards/{auto}     one per customer, keyed in practice by phone:
//                         { fullName, phone, remaining, totalBought, used, ... }
//
// A card is bought or topped up only through the POS bill (processDailyPayment
// calls creditPunchCards_), so every visit sold has a receipt behind it. A
// second purchase with the same phone adds to the existing card rather than
// opening a new one — that is what "ต่อรอบ" means at the counter.
'use strict';
const { onCall } = require('firebase-functions/v2/https');
const { db, FieldValue } = require('./util/admin');
const { requireAuth, authOrNull, ADMIN_OR_KIOSK } = require('./util/authGuard');
const { logAudit_ } = require('./util/auditLog');
const { gymDayKey_ } = require('./util/dates');

const PUNCH_PREFIX = 'เหมาจ่าย:';
const isPunchItemName_ = (n) => (n || '').toString().indexOf(PUNCH_PREFIX) === 0;
const digits_ = (s) => (s || '').toString().replace(/\D/g, '');
const who_ = (authCtx) => authCtx.token.adminRole || authCtx.uid;

// ---------------------------------------------------------------- packages

exports.getPunchPackageList = onCall(async (request) => {
  requireAuth(request, 'admin');
  const snap = await db.collection('punchPackages').get();
  return snap.docs.map((d) => {
    const p = d.data();
    return { docId: d.id, name: p.name, visits: p.visits || 0, price: p.price || 0, status: p.status || 'Active' };
  }).sort((a, b) => a.visits - b.visits);
});

function readPackageInput_(data) {
  const name = (data.name || '').toString().trim();
  const visits = parseInt(data.visits, 10);
  const price = parseFloat(data.price);
  if (!name) return { error: 'กรุณากรอกชื่อแพ็กเกจ' };
  if (isNaN(visits) || visits <= 0 || visits > 1000) return { error: 'จำนวนครั้งต้องเป็นตัวเลข 1–1000' };
  if (isNaN(price) || price < 0) return { error: 'กรุณากรอกราคาให้ถูกต้อง' };
  return { name, visits, price, status: data.status === 'Inactive' ? 'Inactive' : 'Active' };
}

exports.savePunchPackage = onCall(async (request) => {
  const authCtx = authOrNull(request, 'admin');
  if (!authCtx) return { success: false, message: 'Session หมดอายุ กรุณา Login ใหม่' };
  const data = request.data || {};
  try {
    const p = readPackageInput_(data);
    if (p.error) return { success: false, message: p.error };
    if (data.docId) {
      await db.collection('punchPackages').doc(data.docId).set(p, { merge: true });
    } else {
      await db.collection('punchPackages').add({ ...p, createdAt: FieldValue.serverTimestamp() });
    }
    await logAudit_(who_(authCtx), data.docId ? 'EDIT_PUNCH_PACKAGE' : 'ADD_PUNCH_PACKAGE', p.name,
      `แพ็กเกจเหมาจ่าย ${p.visits} ครั้ง ราคา ${p.price} บาท (${p.status})`);
    return { success: true, message: data.docId ? 'แก้ไขแพ็กเกจเหมาจ่ายแล้ว' : 'เพิ่มแพ็กเกจเหมาจ่ายแล้ว' };
  } catch (e) {
    return { success: false, message: e.toString() };
  }
});

exports.deletePunchPackage = onCall(async (request) => {
  const authCtx = authOrNull(request, 'admin');
  if (!authCtx) return { success: false, message: 'Session หมดอายุ กรุณา Login ใหม่' };
  const { docId } = request.data || {};
  try {
    const ref = db.collection('punchPackages').doc(String(docId || ' '));
    const snap = await ref.get();
    if (!snap.exists) return { success: false, message: 'ไม่พบแพ็กเกจนี้' };
    // Cards already sold keep their visits — they never pointed at the package.
    await ref.delete();
    await logAudit_(who_(authCtx), 'DELETE_PUNCH_PACKAGE', snap.data().name, 'ลบแพ็กเกจเหมาจ่าย');
    return { success: true, message: 'ลบแพ็กเกจแล้ว (บัตรที่ขายไปแล้วยังใช้ได้ตามเดิม)' };
  } catch (e) {
    return { success: false, message: e.toString() };
  }
});

// ---------------------------------------------------------------- cards

function cardOut_(doc) {
  const c = doc.data();
  return {
    cardId: doc.id, fullName: c.fullName, phone: c.phone || '',
    remaining: c.remaining || 0, totalBought: c.totalBought || 0, used: c.used || 0,
    lastVisitDate: c.lastVisitDate || '', createdDate: c.createdDate || ''
  };
}

exports.getPunchCards = onCall(async (request) => {
  requireAuth(request, 'admin');
  const snap = await db.collection('punchCards').get();
  return snap.docs.map(cardOut_).sort((a, b) => (a.fullName || '').localeCompare(b.fullName || '', 'th'));
});

async function findCardByPhone_(phone) {
  const d = digits_(phone);
  if (!d) return null;
  // Phones are stored digits-only by creditPunchCards_, so equality is enough.
  const snap = await db.collection('punchCards').where('phone', '==', d).limit(1).get();
  return snap.empty ? null : snap.docs[0];
}

/**
 * Turn the punch lines of a POS bill into priced bill items, before anything
 * is written. Prices and visit counts come from the package the owner set,
 * not from the request, so the till can't sell 30 visits for the price of 10.
 * @returns {{ error?: string, items?: Array }}
 */
async function resolvePunchItems_(rawItems) {
  const out = [];
  for (const it of rawItems) {
    const pk = it.punch || {};
    const pkgSnap = await db.collection('punchPackages').doc(String(pk.packageId || ' ')).get();
    if (!pkgSnap.exists || (pkgSnap.data().status || 'Active') !== 'Active') {
      return { error: '❌ ไม่พบแพ็กเกจเหมาจ่ายนี้ หรือปิดขายอยู่' };
    }
    const fullName = (pk.fullName || '').toString().trim().slice(0, 60);
    const phone = digits_(pk.phone);
    if (!fullName) return { error: '❌ กรุณากรอกชื่อลูกค้าเหมาจ่าย' };
    if (!/^\d{9,10}$/.test(phone)) return { error: `❌ เบอร์โทรของ "${fullName}" ไม่ถูกต้อง (ต้องเป็นตัวเลข 9–10 หลัก)` };
    const p = pkgSnap.data();
    out.push({
      name: `${PUNCH_PREFIX} ${p.name} (${fullName})`,
      price: p.price || 0, qty: 1,
      punchVisits: p.visits, punchFullName: fullName, punchPhone: phone
    });
  }
  return { items: out };
}

/**
 * Add the bought visits to each customer's card, opening one if this phone has
 * none. Run after every check on the sale has passed, so a refused bill never
 * leaves visits behind. Writes the card id onto the item for void/delete.
 */
async function creditPunchCards_(items, receiptNo) {
  const today = gymDayKey_(new Date());
  for (const it of items) {
    if (!it.punchVisits) continue;
    const existing = await findCardByPhone_(it.punchPhone);
    if (existing) {
      const c = existing.data();
      await existing.ref.update({
        remaining: (c.remaining || 0) + it.punchVisits,
        totalBought: (c.totalBought || 0) + it.punchVisits,
        lastPurchaseDate: today, lastReceiptNo: receiptNo
      });
      it.punchCardId = existing.id;
      it.punchTopUp = true;
    } else {
      const ref = await db.collection('punchCards').add({
        fullName: it.punchFullName, phone: it.punchPhone,
        remaining: it.punchVisits, totalBought: it.punchVisits, used: 0,
        createdDate: today, lastPurchaseDate: today, lastReceiptNo: receiptNo,
        createdAt: FieldValue.serverTimestamp()
      });
      it.punchCardId = ref.id;
    }
  }
}

/**
 * Take back the visits a voided or deleted bill sold. Visits already used
 * can't be un-used, so the card floors at 0 and the shortfall is reported.
 */
async function reversePunchItems_(items) {
  const notes = [];
  for (const it of items) {
    if (!it.punchCardId || !it.punchVisits) continue;
    const ref = db.collection('punchCards').doc(it.punchCardId);
    const snap = await ref.get();
    if (!snap.exists) continue;
    const c = snap.data();
    const take = Math.min(c.remaining || 0, it.punchVisits);
    await ref.update({
      remaining: (c.remaining || 0) - take,
      totalBought: Math.max(0, (c.totalBought || 0) - it.punchVisits)
    });
    if (take < it.punchVisits) notes.push(`${c.fullName} ใช้ไปแล้ว ${it.punchVisits - take} ครั้ง หักคืนได้ ${take} ครั้ง`);
  }
  return notes;
}

// ---------------------------------------------------------------- check-in

/**
 * One visit off the card, at most once per gym day.
 *
 * The day log and the decrement happen in one transaction: two taps on the
 * button a second apart must not both see "1 left" and take two.
 */
exports.punchCheckIn = onCall(async (request) => {
  const authCtx = authOrNull(request, ADMIN_OR_KIOSK);
  if (!authCtx) return { success: false, message: 'Session หมดอายุ กรุณา Login ใหม่' };
  const cardId = String((request.data || {}).cardId || '');
  if (!cardId) return { success: false, message: 'ไม่พบบัตรเหมาจ่าย' };
  try {
    const day = gymDayKey_(new Date());
    const cardRef = db.collection('punchCards').doc(cardId);
    const logRef = db.collection('checkinLogs').doc(`punch_${cardId}__${day}`);
    const result = await db.runTransaction(async (tx) => {
      const [cardSnap, logSnap] = [await tx.get(cardRef), await tx.get(logRef)];
      if (!cardSnap.exists) return { success: false, message: 'ไม่พบบัตรเหมาจ่ายนี้' };
      const c = cardSnap.data();
      if (logSnap.exists) {
        return { success: false, already: true, remaining: c.remaining || 0,
          message: `⚠️ "${c.fullName}" เช็คอินไปแล้ววันนี้ (เหลือ ${c.remaining || 0} ครั้ง)` };
      }
      if ((c.remaining || 0) <= 0) {
        return { success: false, remaining: 0, message: `❌ "${c.fullName}" ใช้ครบแล้ว — ต่อรอบได้ที่หน้า POS` };
      }
      const left = (c.remaining || 0) - 1;
      tx.create(logRef, {
        timestamp: FieldValue.serverTimestamp(), date: day, status: 'SUCCESS',
        kind: 'punch', punchCardId: cardId, memberDocId: `punch_${cardId}`,
        name: c.fullName, fingerprintId: '',
        details: `เหมาจ่าย เหลือ ${left}/${c.totalBought || 0} ครั้ง (เช็คอินโดย ${who_(authCtx)})`
      });
      tx.update(cardRef, { remaining: left, used: (c.used || 0) + 1, lastVisitDate: day });
      return { success: true, remaining: left, total: c.totalBought || 0, fullName: c.fullName,
        message: `🟢 เช็คอิน "${c.fullName}" แล้ว — เหลืออีก ${left} ครั้ง` };
    });
    if (result.success) {
      await logAudit_(who_(authCtx), 'PUNCH_CHECK_IN', result.fullName, `เช็คอินเหมาจ่าย เหลือ ${result.remaining}/${result.total} ครั้ง`);
    }
    return result;
  } catch (e) {
    return { success: false, message: e.toString() };
  }
});

/** Fix a typo in a name or phone, or correct the count by hand (audited). */
exports.updatePunchCard = onCall(async (request) => {
  const authCtx = authOrNull(request, 'admin');
  if (!authCtx) return { success: false, message: 'Session หมดอายุ กรุณา Login ใหม่' };
  const data = request.data || {};
  try {
    const ref = db.collection('punchCards').doc(String(data.cardId || ' '));
    const snap = await ref.get();
    if (!snap.exists) return { success: false, message: 'ไม่พบบัตรเหมาจ่ายนี้' };
    const c = snap.data();
    const fullName = (data.fullName || '').toString().trim().slice(0, 60) || c.fullName;
    const phone = digits_(data.phone) || c.phone;
    if (!/^\d{9,10}$/.test(phone)) return { success: false, message: 'เบอร์โทรไม่ถูกต้อง' };
    if (phone !== c.phone) {
      const other = await findCardByPhone_(phone);
      if (other && other.id !== snap.id) return { success: false, message: `เบอร์นี้เป็นของบัตร "${other.data().fullName}" อยู่แล้ว` };
    }
    const remaining = data.remaining === undefined ? c.remaining : parseInt(data.remaining, 10);
    if (isNaN(remaining) || remaining < 0) return { success: false, message: 'จำนวนครั้งคงเหลือไม่ถูกต้อง' };
    await ref.update({ fullName, phone, remaining });
    await logAudit_(who_(authCtx), 'EDIT_PUNCH_CARD', fullName,
      `แก้บัตรเหมาจ่าย${remaining !== c.remaining ? ` คงเหลือ ${c.remaining} → ${remaining}` : ''}${phone !== c.phone ? ' เปลี่ยนเบอร์' : ''}${fullName !== c.fullName ? ` ชื่อเดิม ${c.fullName}` : ''}`);
    return { success: true, message: 'บันทึกแล้ว' };
  } catch (e) {
    return { success: false, message: e.toString() };
  }
});

module.exports.isPunchItemName_ = isPunchItemName_;
module.exports.resolvePunchItems_ = resolvePunchItems_;
module.exports.creditPunchCards_ = creditPunchCards_;
module.exports.reversePunchItems_ = reversePunchItems_;
module.exports.findPunchCardsByPhone_ = async (phone) => {
  const d = await findCardByPhone_(phone);
  return d ? [cardOut_(d)] : [];
};
