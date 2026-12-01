// Daily POS — ported from apps-script-source-refactored/11_DailyPOS.js.
// `dailyPayments` doc ID: auto (looked up by `receiptNo`). `expenses` doc ID:
// auto. `dailyPaymentOverrides` doc ID: the date itself ("yyyy-MM-dd").
'use strict';
const { onCall } = require('firebase-functions/v2/https');
const { db, FieldValue } = require('./util/admin');
const { requireAuth, authOrNull, ADMIN_OR_KIOSK, isKiosk_ } = require('./util/authGuard');
const { logAudit_ } = require('./util/auditLog');
const { getNextReceiptNumber_ } = require('./util/receiptNumber');
const config = require('./00_config');
const { resolvePunchItems_, creditPunchCards_, reversePunchItems_ } = require('./20_punch');

function isDayPassItemName_(itemName) {
  return (itemName || '').toString().indexOf('ค่าเข้าใช้บริการฟิตเนสรายวัน') !== -1;
}
function isMembershipItemName_(itemName) {
  return (itemName || '').toString().indexOf('สมัครสมาชิกรายเดือน') !== -1;
}
function isTrainerFeeItemName_(itemName) {
  return (itemName || '').toString().indexOf('ค่าเทรนเนอร์:') !== -1;
}

// Blank means transfer here — matches the original expensePaymentMethod_(),
// where older rows without the column are treated as โอนเงิน.
function expensePaymentMethod_(rawValue) {
  const v = (rawValue || '').toString().trim();
  if (!v) return 'โอนเงิน';
  return (v === 'โอนเงิน' || v === 'transfer') ? 'โอนเงิน' : 'เงินสด';
}

// A hand-entered daily total stops reflecting reality the moment a real bill,
// refund or expense lands on that date, so drop the override and go back to
// computing from the bills. Never throws: failing to unlock must not take the
// payment or refund down with it.
async function clearRevenueOverrideForDate_(dateStr, user, note) {
  try {
    if (!dateStr) return false;
    const ref = db.collection('dailyPaymentOverrides').doc(dateStr);
    if (!(await ref.get()).exists) return false;
    await ref.delete();
    await logAudit_(user || 'system', 'AUTO_CLEAR_REVENUE_OVERRIDE', dateStr,
      `ยกเลิกยอดที่แก้เองของวันที่ ${dateStr} อัตโนมัติ เพราะมีรายการใหม่: ${note || '-'}`);
    return true;
  } catch (e) {
    return false;
  }
}

// Firestore Timestamp | Date | "yyyy-MM-dd" -> "yyyy-MM-dd"
function toOverrideDateKey_(value) {
  if (!value) return '';
  if (typeof value.toDate === 'function') return value.toDate().toISOString().slice(0, 10);
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return value.toString().slice(0, 10);
}

module.exports.clearRevenueOverrideForDate_ = clearRevenueOverrideForDate_;
module.exports.toOverrideDateKey_ = toOverrideDateKey_;

async function getDailyPassPrices_() {
  const snap = await db.collection('config').doc('dailyPassPrices').get();
  const d = snap.exists ? snap.data() : {};
  return {
    student: typeof d.student === 'number' ? d.student : config.DEFAULT_DAILY_PRICE_STUDENT,
    adult: typeof d.adult === 'number' ? d.adult : config.DEFAULT_DAILY_PRICE_ADULT
  };
}

// ---- Revenue overrides ----

exports.setDailyRevenueOverride = onCall(async (request) => {
  const authCtx = authOrNull(request, 'admin');
  if (!authCtx) return { success: false, message: 'Session หมดอายุ กรุณา Login ใหม่' };
  const { dateStr, membership, dayPass, products, cash, transfer } = request.data || {};
  try {
    if (!dateStr) return { success: false, message: 'ไม่พบวันที่' };
    const mVal = parseFloat(membership), dVal = parseFloat(dayPass), pVal = parseFloat(products);
    const cashVal = parseFloat(cash), transferVal = parseFloat(transfer);
    for (const v of [mVal, dVal, pVal, cashVal, transferVal]) {
      if (isNaN(v) || v < 0) return { success: false, message: 'กรุณากรอกตัวเลขให้ถูกต้องทุกช่อง (ต้องไม่ติดลบ)' };
    }
    await db.collection('dailyPaymentOverrides').doc(dateStr).set({
      cash: cashVal, transfer: transferVal, updatedBy: authCtx.token.adminRole || authCtx.uid,
      updatedAt: FieldValue.serverTimestamp(), membership: mVal, dayPass: dVal, products: pVal
    });
    await logAudit_(authCtx.token.adminRole || authCtx.uid, 'EDIT_REVENUE_REPORT', dateStr,
      `แก้ไขยอดวันที่ ${dateStr} เป็นสมาชิก ${mVal}, รายวัน ${dVal}, สินค้า ${pVal}, เงินสด ${cashVal}, โอน ${transferVal}`);
    return { success: true, message: `🟢 บันทึกยอดวันที่ ${dateStr} สำเร็จแล้ว!` };
  } catch (e) {
    return { success: false, message: e.toString() };
  }
});

exports.clearDailyRevenueOverride = onCall(async (request) => {
  const authCtx = authOrNull(request, 'admin');
  if (!authCtx) return { success: false, message: 'Session หมดอายุ กรุณา Login ใหม่' };
  const { dateStr } = request.data || {};
  try {
    const ref = db.collection('dailyPaymentOverrides').doc(dateStr);
    if (!(await ref.get()).exists) return { success: true, message: 'วันนี้ไม่มีการแก้ไขเองอยู่แล้ว' };
    await ref.delete();
    await logAudit_(authCtx.token.adminRole || authCtx.uid, 'CLEAR_REVENUE_OVERRIDE', dateStr, `ยกเลิกการแก้ไขยอดเอง กลับไปใช้ค่าคำนวณอัตโนมัติของวันที่ ${dateStr}`);
    return { success: true, message: '🟢 รีเซ็ตกลับเป็นยอดที่คำนวณอัตโนมัติแล้ว' };
  } catch (e) {
    return { success: false, message: e.toString() };
  }
});

// ---- Expenses ----

exports.addExpense = onCall(async (request) => {
  const authCtx = authOrNull(request, 'admin');
  if (!authCtx) return { success: false, message: 'Session หมดอายุ กรุณา Login ใหม่' };
  const { dateStr, description, amount, paymentMethod } = request.data || {};
  try {
    const desc = (description || '').toString().trim();
    const amt = parseFloat(amount);
    if (!desc) return { success: false, message: 'กรุณากรอกรายการที่ซื้อ' };
    if (isNaN(amt) || amt <= 0) return { success: false, message: 'กรุณากรอกจำนวนเงินให้ถูกต้อง' };
    if (!dateStr) return { success: false, message: 'กรุณาเลือกวันที่' };

    const method = expensePaymentMethod_(paymentMethod);
    const actor = authCtx.token.adminRole || authCtx.uid;
    await db.collection('expenses').add({ timestamp: FieldValue.serverTimestamp(), date: dateStr, description: desc, amount: amt, addedBy: actor, paymentMethod: method });
    // Deliberately does NOT clear a hand-entered total for this date. An
    // expense doesn't change the day's takings, so it can't make those figures
    // stale — and the report subtracts it from them anyway. Wiping the
    // override here made a whole day's typed-in numbers vanish the moment the
    // owner recorded a purchase.
    await logAudit_(actor, 'ADD_EXPENSE', desc, `บันทึกรายจ่ายวันที่ ${dateStr} จำนวน ${amt.toLocaleString('th-TH')} บาท (${method})`);
    return { success: true, message: `🟢 บันทึกรายจ่ายสำเร็จแล้ว! (${method})` };
  } catch (e) {
    return { success: false, message: e.toString() };
  }
});

exports.getExpenseList = onCall(async (request) => {
  requireAuth(request, 'admin');
  const { startDateStr, endDateStr } = request.data || {};
  try {
    const snap = await db.collection('expenses').get();
    const list = [];
    snap.forEach((doc) => {
      const e = doc.data();
      if (startDateStr && e.date < startDateStr) return;
      if (endDateStr && e.date > endDateStr) return;
      list.push({ docId: doc.id, date: e.date, description: e.description, amount: e.amount || 0, addedBy: e.addedBy || '', editedBy: e.editedBy || '', paymentMethod: expensePaymentMethod_(e.paymentMethod) });
    });
    list.sort((a, b) => (a.date < b.date ? 1 : (a.date > b.date ? -1 : 0)));
    return list;
  } catch (e) {
    return [];
  }
});

// Correcting a typo shouldn't mean deleting the row and re-typing it, which
// loses who recorded it and when. Same field rules as addExpense.
exports.updateExpense = onCall(async (request) => {
  const authCtx = authOrNull(request, 'admin');
  if (!authCtx) return { success: false, message: 'Session หมดอายุ กรุณา Login ใหม่' };
  const { docId, dateStr, description, amount, paymentMethod } = request.data || {};
  try {
    const desc = (description || '').toString().trim();
    const amt = parseFloat(amount);
    if (!desc) return { success: false, message: 'กรุณากรอกรายการที่ซื้อ' };
    if (isNaN(amt) || amt <= 0) return { success: false, message: 'กรุณากรอกจำนวนเงินให้ถูกต้อง' };
    if (!dateStr) return { success: false, message: 'กรุณาเลือกวันที่' };

    const ref = db.collection('expenses').doc(docId);
    const snap = await ref.get();
    if (!snap.exists) return { success: false, message: 'ไม่พบรายการนี้' };

    const before = snap.data();
    const method = expensePaymentMethod_(paymentMethod);
    const actor = authCtx.token.adminRole || authCtx.uid;
    // timestamp and addedBy are left alone on purpose — they record the
    // original entry, not this correction.
    await ref.update({ date: dateStr, description: desc, amount: amt, paymentMethod: method, editedBy: actor, editedAt: FieldValue.serverTimestamp() });
    await logAudit_(actor, 'EDIT_EXPENSE', desc,
      `แก้รายจ่าย: ${before.date} ${before.description} ${(before.amount || 0).toLocaleString('th-TH')} (${expensePaymentMethod_(before.paymentMethod)})`
      + ` → ${dateStr} ${desc} ${amt.toLocaleString('th-TH')} (${method})`);
    return { success: true, message: `🟢 แก้ไขรายจ่าย "${desc}" แล้ว (${method})` };
  } catch (e) {
    return { success: false, message: e.toString() };
  }
});

exports.deleteExpense = onCall(async (request) => {
  const authCtx = authOrNull(request, 'admin');
  if (!authCtx) return { success: false, message: 'Session หมดอายุ กรุณา Login ใหม่' };
  const { docId } = request.data || {};
  try {
    const ref = db.collection('expenses').doc(docId);
    const snap = await ref.get();
    if (!snap.exists) return { success: false, message: 'ไม่พบรายการนี้' };
    const desc = snap.data().description;
    const actor = authCtx.token.adminRole || authCtx.uid;
    await ref.delete();
    // Same reasoning as addExpense: removing a purchase doesn't invalidate a
    // hand-entered day's takings.
    await logAudit_(actor, 'DELETE_EXPENSE', desc, 'ลบรายการรายจ่ายออกจากระบบ');
    return { success: true, message: `ลบรายการ "${desc}" ออกจากระบบสำเร็จ` };
  } catch (e) {
    return { success: false, message: e.toString() };
  }
});

// ---- Daily POS sale ----

/**
 * A kiosk sale, rebuilt from the request with the gym's own prices.
 *
 * At the counter, staff may type a price — a regular gets a deal, an item is
 * marked down — so the POS sends prices and the server takes them. The cabinet
 * has no such discretion, so for it every price is looked up here, and the
 * discount, coupon, trainer-fee and slipConfirmed fields are simply not
 * carried over. A kiosk token taken off the machine can still only buy what
 * is on sale, at what it costs.
 */
async function kioskSaleData_(data) {
  const prices = await getDailyPassPrices_();
  const dayPassItems = (Array.isArray(data.dayPassItems) ? data.dayPassItems : []).map((dp) => {
    const type = dp.type === 'student' ? 'student' : 'adult';
    return { type, qty: Math.min(Math.max(parseInt(dp.qty, 10) || 0, 0), 10), price: prices[type] };
  });

  const products = await db.collection('products').get();
  const byName = new Map(products.docs.map((d) => [d.data().name, d.data()]));
  const items = [];
  for (const it of (Array.isArray(data.items) ? data.items : [])) {
    const p = byName.get(it.name);
    if (!p || (p.status || 'Active') !== 'Active') return { error: `❌ ไม่มีสินค้า "${it.name}" วางขาย` };
    items.push({ name: p.name, price: p.price || 0, qty: Math.min(Math.max(parseInt(it.qty, 10) || 1, 1), 50) });
  }

  return {
    data: {
      customerName: String(data.customerName || '').trim().slice(0, 40) || 'ลูกค้าหน้าตู้บริการตนเอง',
      phone: '',
      dayPassItems,
      items,
      trainerFees: [],
      couponCode: '',
      manualDiscountType: '',
      manualDiscountValue: 0,
      paymentMethod: data.paymentMethod === 'transfer' ? 'transfer' : 'cash',
      qrData: data.qrData
    }
  };
}

exports.processDailyPayment = onCall(async (request) => {
  const authCtx = authOrNull(request, ADMIN_OR_KIOSK);
  if (!authCtx) return { success: false, message: 'Session หมดอายุ กรุณา Login ใหม่' };
  let data = request.data || {};
  try {
    if (isKiosk_(authCtx)) {
      const k = await kioskSaleData_(data);
      if (k.error) return { success: false, message: k.error };
      data = k.data;
    }
    const name = (data.customerName || '').toString().trim();
    if (!name) return { success: false, message: 'กรุณากรอกชื่อลูกค้า' };

    const items = [];
    let dayPassSubtotal = 0;
    const dayPassItems = data.dayPassItems || [];
    if (dayPassItems.length > 0) {
      const prices = await getDailyPassPrices_();
      for (const dp of dayPassItems) {
        const qty = parseInt(dp.qty, 10) || 0;
        if (qty <= 0) continue;
        let priceVal = parseFloat(dp.price);
        if (isNaN(priceVal) || priceVal < 0) priceVal = dp.type === 'student' ? prices.student : prices.adult;
        const label = dp.type === 'student' ? 'นักเรียน/นักศึกษา' : 'ผู้ใหญ่';
        items.push({ name: `ค่าเข้าใช้บริการฟิตเนสรายวัน (${label})`, price: priceVal, qty });
        dayPassSubtotal += priceVal * qty;
      }
    }

    let productSubtotal = 0;
    // บัตรเหมาจ่ายราคามาจากแพ็กเกจที่เจ้าของตั้ง ไม่ใช่ราคาที่หน้าเคาน์เตอร์ส่งมา
    const punchRaw = (Array.isArray(data.items) ? data.items : []).filter((it) => it && it.punch);
    if (punchRaw.length) {
      if (isKiosk_(authCtx)) return { success: false, message: '❌ ตู้ขายบัตรเหมาจ่ายไม่ได้ กรุณาซื้อที่เคาน์เตอร์' };
      const r = await resolvePunchItems_(punchRaw);
      if (r.error) return { success: false, message: r.error };
      r.items.forEach((pi) => { items.push(pi); productSubtotal += pi.price; });
    }
    if (data.items && data.items.length > 0) {
      for (const it of data.items) {
        if (it && it.punch) continue;
        const p = parseFloat(it.price) || 0;
        const q = parseInt(it.qty, 10) || 1;
        if (p > 0 && q > 0) { items.push({ name: it.name, price: p, qty: q }); productSubtotal += p * q; }
      }
    }

    let trainerFeeSubtotal = 0;
    const trainerFees = data.trainerFees || [];
    for (const tf of trainerFees) {
      const tfName = (tf.name || '').toString().trim();
      const tfAmount = parseFloat(tf.amount) || 0;
      if (tfName && tfAmount > 0) { items.push({ name: `ค่าเทรนเนอร์: ${tfName}`, price: tfAmount, qty: 1 }); trainerFeeSubtotal += tfAmount; }
    }

    if (items.length === 0) return { success: false, message: 'กรุณาเลือกอย่างน้อยค่าเข้ายิม สินค้า หรือค่าเทรนเนอร์อย่างใดอย่างหนึ่ง' };

    let totalAmount = Math.round((dayPassSubtotal + productSubtotal + trainerFeeSubtotal) * 100) / 100;
    if (totalAmount <= 0) return { success: false, message: 'ยอดชำระต้องมากกว่า 0 บาท' };

    const couponCode = (data.couponCode || '').toString().trim();
    let couponResult = null;
    if (couponCode) {
      if (dayPassSubtotal <= 0) return { success: false, message: '❌ ไม่มีค่าเข้ายิมในบิลนี้ ใช้ส่วนลดไม่ได้ (ส่วนลดใช้ได้กับค่าเข้ายิมเท่านั้น ไม่รวมสินค้า)' };
      const { validateCoupon_ } = require('./06_coupons');
      couponResult = await validateCoupon_(couponCode, dayPassSubtotal, 'daily');
      if (!couponResult.valid) return { success: false, message: couponResult.message };
      items.push({ name: `ส่วนลดคูปอง (${couponResult.code})`, price: -couponResult.discountAmount, qty: 1 });
      dayPassSubtotal = couponResult.finalAmount;
      totalAmount -= couponResult.discountAmount;
    }

    const manualDiscountType = (data.manualDiscountType || '').toString().trim();
    const manualDiscountValue = parseFloat(data.manualDiscountValue) || 0;
    if (manualDiscountType && manualDiscountValue > 0) {
      if (dayPassSubtotal <= 0) return { success: false, message: '❌ ไม่มีค่าเข้ายิมในบิลนี้ ใช้ส่วนลดไม่ได้ (ส่วนลดใช้ได้กับค่าเข้ายิมเท่านั้น ไม่รวมสินค้า)' };
      let manualDiscountAmount = manualDiscountType === 'Fixed' ? manualDiscountValue : Math.round(dayPassSubtotal * (manualDiscountValue / 100) * 100) / 100;
      if (manualDiscountAmount > dayPassSubtotal) manualDiscountAmount = dayPassSubtotal;
      const manualDiscountLabel = manualDiscountType === 'Fixed' ? manualDiscountValue.toLocaleString('th-TH') + ' บาท' : manualDiscountValue + '%';
      items.push({ name: `ส่วนลดพิเศษ (${manualDiscountLabel})`, price: -manualDiscountAmount, qty: 1 });
      dayPassSubtotal = Math.round((dayPassSubtotal - manualDiscountAmount) * 100) / 100;
      totalAmount = Math.round((totalAmount - manualDiscountAmount) * 100) / 100;
    }

    // Stock check before committing the sale (skip day-pass line items, which aren't tracked products).
    const stockDeductions = [];
    for (const item of items) {
      if (isDayPassItemName_(item.name) || item.punchVisits) continue;
      const prodSnap = await db.collection('products').where('name', '==', item.name).limit(1).get();
      if (prodSnap.empty) continue;
      const prodDoc = prodSnap.docs[0];
      const stockVal = prodDoc.data().stock;
      if (stockVal === '' || stockVal === null || typeof stockVal === 'undefined') continue;
      if (stockVal < item.qty) return { success: false, message: `❌ สินค้า "${item.name}" เหลือไม่พอ (คงเหลือ ${stockVal} ชิ้น)` };
      stockDeductions.push({ ref: prodDoc.ref, newStock: stockVal - item.qty });
    }

    // หลักฐานการโอน ตรวจด้วยกติกาเดียวกับการต่ออายุและการสมัครสมาชิก
    const { checkPaymentProof_ } = require('./util/slip');
    const proof = await checkPaymentProof_(data);
    if (!proof.ok) return { success: false, message: proof.message };

    const receiptNo = await getNextReceiptNumber_();
    // Every check has passed; only now do the visits land on the cards, so a
    // refused bill can't leave free visits behind.
    await creditPunchCards_(items, receiptNo);
    const phone = (data.phone || '').toString().trim();
    const paymentMethod = data.paymentMethod === 'transfer' ? 'โอนเงิน' : 'เงินสด';
    await db.collection('dailyPayments').add({
      timestamp: FieldValue.serverTimestamp(), customerName: name, phone, amount: totalAmount, receiptNo,
      itemsJson: JSON.stringify(items), refundStatus: '', refundReason: '', refundedBy: '', refundedAt: '', paymentMethod,
      qrData: proof.qrData,
      // ใครเป็นคนรับรอง เมื่อไม่มีสลิปมายืนยัน
      slipConfirmedManually: proof.confirmedManually,
      slipConfirmedBy: proof.confirmedManually ? (authCtx.token.adminRole || authCtx.uid) : ''
    });
    if (couponResult) {
      const { applyCouponUsage_ } = require('./06_coupons');
      await applyCouponUsage_(couponResult.docId);
    }
    for (const d of stockDeductions) await d.ref.update({ stock: d.newStock });

    const itemSummary = items.map((it) => it.name + (it.qty > 1 ? ` x${it.qty}` : '')).join(', ');
    await clearRevenueOverrideForDate_(new Date().toISOString().slice(0, 10), authCtx.token.adminRole || authCtx.uid, `รับชำระเงินรายวัน ใบเสร็จ ${receiptNo}`);
    await logAudit_(authCtx.token.adminRole || authCtx.uid, 'DAILY_PAYMENT', name, `รับชำระ ${totalAmount} บาท (${itemSummary}) ใบเสร็จ: ${receiptNo}`);
    return { success: true, message: `🟢 รับชำระเงินสำเร็จ! ยอดรวม ${totalAmount.toLocaleString('th-TH')} บาท เลขที่ใบเสร็จ: ${receiptNo}`, receiptNo, totalAmount };
  } catch (e) {
    return { success: false, message: e.toString() };
  }
});

// Plain function (not onCall-wrapped) so 10_receipts.js can call the same
// logic directly for PDF export — onCall()'s wrapper isn't callable in-process.
async function getDailyPaymentLogsCore_() {
  try {
    const snap = await db.collection('dailyPayments').orderBy('timestamp', 'desc').limit(20).get();
    return snap.docs.map((doc) => {
      const d = doc.data();
      let items = [];
      try { items = d.itemsJson ? JSON.parse(d.itemsJson) : []; } catch (e2) { items = []; }
      return {
        docId: doc.id, timestamp: d.timestamp ? d.timestamp.toDate().toISOString() : '',
        customerName: d.customerName, phone: d.phone || '', amount: d.amount || 0, receiptNo: d.receiptNo || '',
        items, itemSummary: items.map((it) => it.name + (it.qty > 1 ? ` x${it.qty}` : '')).join(', '),
        refundStatus: d.refundStatus || '', refundReason: d.refundReason || '', paymentMethod: d.paymentMethod || 'เงินสด'
      };
    });
  } catch (e) {
    return [];
  }
}

exports.getDailyPaymentLogs = onCall(async (request) => {
  requireAuth(request, 'admin');
  return getDailyPaymentLogsCore_();
});

module.exports.getDailyPaymentLogsCore_ = getDailyPaymentLogsCore_;

exports.updateDailyPaymentMethod = onCall(async (request) => {
  const authCtx = authOrNull(request, 'admin');
  if (!authCtx) return { success: false, message: 'Session หมดอายุ กรุณา Login ใหม่' };
  const { receiptNo, paymentMethod } = request.data || {};
  try {
    const method = (paymentMethod === 'transfer' || paymentMethod === 'โอนเงิน') ? 'โอนเงิน' : 'เงินสด';
    const snap = await db.collection('dailyPayments').where('receiptNo', '==', receiptNo.toString()).limit(1).get();
    if (snap.empty) return { success: false, message: `ไม่พบใบเสร็จเลขที่ ${receiptNo}` };
    const doc = snap.docs[0];
    await doc.ref.update({ paymentMethod: method });
    await clearRevenueOverrideForDate_(toOverrideDateKey_(doc.data().timestamp), authCtx.token.adminRole || authCtx.uid, `แก้วิธีชำระเงินใบเสร็จ ${receiptNo}`);
    await logAudit_(authCtx.token.adminRole || authCtx.uid, 'EDIT_PAYMENT_METHOD', doc.data().customerName, `แก้ไขวิธีชำระเงินใบเสร็จ ${receiptNo} เป็น ${method}`);
    return { success: true, message: `🟢 แก้ไขวิธีชำระเงินเป็น "${method}" แล้ว` };
  } catch (e) {
    return { success: false, message: e.toString() };
  }
});

exports.voidDailyPayment = onCall(async (request) => {
  const authCtx = authOrNull(request, 'admin');
  if (!authCtx) return { success: false, message: 'Session หมดอายุ กรุณา Login ใหม่' };
  const { receiptNo, reason } = request.data || {};
  try {
    const snap = await db.collection('dailyPayments').where('receiptNo', '==', receiptNo).limit(1).get();
    if (snap.empty) return { success: false, message: 'ไม่พบใบเสร็จนี้ในระบบ' };
    const doc = snap.docs[0];
    const d = doc.data();
    if (d.refundStatus === 'Refunded') return { success: false, message: 'ใบเสร็จนี้ถูกยกเลิก/คืนเงินไปแล้ว' };

    await doc.ref.update({ refundStatus: 'Refunded', refundReason: reason || '', refundedBy: authCtx.token.adminRole || authCtx.uid, refundedAt: FieldValue.serverTimestamp() });

    try {
      const refundedItems = d.itemsJson ? JSON.parse(d.itemsJson) : [];
      for (const it of refundedItems) {
        if (isDayPassItemName_(it.name)) continue;
        const prodSnap = await db.collection('products').where('name', '==', it.name).limit(1).get();
        if (prodSnap.empty) continue;
        const prodDoc = prodSnap.docs[0];
        const stockVal = prodDoc.data().stock;
        if (stockVal === '' || stockVal === null || typeof stockVal === 'undefined') continue;
        await prodDoc.ref.update({ stock: stockVal + (it.qty || 1) });
      }
    } catch (e3) { /* don't fail the refund if stock restore fails */ }

    // Money back means the visits it bought go back too.
    let punchNotes = [];
    try { punchNotes = await reversePunchItems_(d.itemsJson ? JSON.parse(d.itemsJson) : []); } catch (e4) { /* reported below if any */ }

    await clearRevenueOverrideForDate_(toOverrideDateKey_(d.timestamp), authCtx.token.adminRole || authCtx.uid, `ยกเลิก/คืนเงินใบเสร็จ ${receiptNo}`);
    await logAudit_(authCtx.token.adminRole || authCtx.uid, 'VOID_DAILY_PAYMENT', d.customerName, `ยกเลิก/คืนเงินใบเสร็จ ${receiptNo} ยอด ${d.amount} บาท เหตุผล: ${reason || '-'}${punchNotes.length ? ' · ' + punchNotes.join(' · ') : ''}`);
    return { success: true, message: `🟢 ยกเลิก/คืนเงินใบเสร็จ ${receiptNo} เรียบร้อยแล้ว${punchNotes.map((n) => '\n⚠️ ' + n).join('')}` };
  } catch (e) {
    return { success: false, message: e.toString() };
  }
});

exports.deleteDailyPaymentLog = onCall(async (request) => {
  const authCtx = authOrNull(request, 'admin');
  if (!authCtx) return { success: false, message: 'Session หมดอายุ กรุณา Login ใหม่' };
  const { receiptNo } = request.data || {};
  try {
    const snap = await db.collection('dailyPayments').where('receiptNo', '==', receiptNo).limit(1).get();
    if (snap.empty) return { success: false, message: `ไม่พบใบเสร็จเลขที่ ${receiptNo}` };
    const doc = snap.docs[0];
    const custName = doc.data().customerName;
    const billDate = toOverrideDateKey_(doc.data().timestamp);
    // A bill deleted (not voided) still sold visits; take them back unless a
    // void already did.
    if (doc.data().refundStatus !== 'Refunded') {
      try { await reversePunchItems_(doc.data().itemsJson ? JSON.parse(doc.data().itemsJson) : []); } catch (e2) { /* deletion proceeds */ }
    }
    await doc.ref.delete();
    await clearRevenueOverrideForDate_(billDate, authCtx.token.adminRole || authCtx.uid, `ลบบิลรายวัน ใบเสร็จ ${receiptNo}`);
    await logAudit_(authCtx.token.adminRole || authCtx.uid, 'DELETE_DAILY_PAYMENT', custName, `ลบรายการชำระเงินรายวัน ใบเสร็จ: ${receiptNo}`);
    return { success: true, message: 'ลบรายการเรียบร้อยแล้ว' };
  } catch (e) {
    return { success: false, message: e.toString() };
  }
});
