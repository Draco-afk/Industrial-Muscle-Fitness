// Reports / Dashboard — ported from
// apps-script-source-refactored/13_Reports_Dashboard.js. Reads the full
// payments/dailyPayments/expenses/overrides collections and aggregates
// in-memory, same approach as the original's full-sheet scans (fine at this
// gym's data volume).
'use strict';
const { onCall } = require('firebase-functions/v2/https');
const { db } = require('./util/admin');
const { requireAuth } = require('./util/authGuard');
const { daysUntil_, isExpired_, gymDayKey_, gymTimeStr_, gymDayLabel_, isStaff_ } = require('./util/dates');
const config = require('./00_config');

function isDayPassItemName_(n) { return (n || '').toString().indexOf('ค่าเข้าใช้บริการฟิตเนสรายวัน') !== -1; }
// แยกว่าเป็นค่าเข้าของนักเรียนหรือผู้ใหญ่ จากชื่อรายการที่ POS บันทึกไว้
// บิลเก่าที่ไม่มี itemsJson จะแยกไม่ได้ ตกไปอยู่กลุ่ม 'unknown' ตามจริง
// ดีกว่าเดาว่าเป็นผู้ใหญ่แล้วทำให้ตัวเลขที่เอาไปใช้จริงเพี้ยน
function dayPassKind_(n) {
  const t = (n || '').toString();
  if (t.indexOf('นักเรียน') !== -1 || t.indexOf('นักศึกษา') !== -1) return 'student';
  if (t.indexOf('ผู้ใหญ่') !== -1) return 'adult';
  return 'unknown';
}
function isMembershipItemName_(n) { return (n || '').toString().indexOf('สมัครสมาชิกรายเดือน') !== -1; }
const { isPunchItemName_ } = require('./20_punch');

// Payments written since the split carry `kind`. Older ones don't, so a
// payment is taken as the signup when it was rung up within this long of the
// member being created — that is the add-member form charging on save. Any
// other payment for a member is a renewal.
const SIGNUP_MATCH_MS = 15 * 60 * 1000;
function paymentKind_(p, createdByName, createdById) {
  if (p.kind === 'new' || p.kind === 'renewal') return p.kind;
  const ts = p.timestamp.toDate().getTime();
  const created = (p.memberDocId && createdById[p.memberDocId]) || createdByName[p.memberName] || [];
  return created.some((c) => Math.abs(c - ts) <= SIGNUP_MATCH_MS) ? 'new' : 'renewal';
}
function isTrainerFeeItemName_(n) { return (n || '').toString().indexOf('ค่าเทรนเนอร์:') !== -1; }
// Coupon / manual discounts are stored as negative-price line items. They only
// ever apply to the day-pass subtotal (enforced in processDailyPayment), so
// they have to be booked against day-pass revenue. Without this they fall into
// the products catch-all below and show up as negative product revenue — and
// as bogus entries in the top-products list.
function isDiscountItemName_(n) { return (n || '').toString().indexOf('ส่วนลด') !== -1; }

// The gym is in Thailand, which has no DST, so a fixed offset is exact.
const GYM_UTC_OFFSET = '+07:00';
const GYM_OFFSET_MS = 7 * 60 * 60 * 1000;

exports.getMonthlyStats = onCall(async (request) => {
  requireAuth(request, 'admin');
  try {
    const monthsBack = 6;
    const now = new Date();
    const buckets = [];
    const keyIndex = {};
    for (let m = monthsBack - 1; m >= 0; m--) {
      const d = new Date(now.getFullYear(), now.getMonth() - m, 1);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      const label = d.toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
      const bucket = { key, label, newMembers: 0, revenue: 0 };
      buckets.push(bucket);
      keyIndex[key] = bucket;
    }

    const memberSnap = await db.collection('members').get();
    memberSnap.forEach((doc) => {
      const startRaw = doc.data().startDate;
      if (!startRaw || isStaff_(doc.data())) return; // a staff account isn't a new member
      const key = startRaw.slice(0, 7);
      if (keyIndex[key]) keyIndex[key].newMembers++;
    });

    const paySnap = await db.collection('payments').get();
    paySnap.forEach((doc) => {
      const p = doc.data();
      if (!p.timestamp || p.refundStatus === 'Refunded') return;
      const key = p.timestamp.toDate().toISOString().slice(0, 7);
      if (keyIndex[key]) keyIndex[key].revenue += p.amount || 0;
    });

    const dailySnap = await db.collection('dailyPayments').get();
    dailySnap.forEach((doc) => {
      const d = doc.data();
      if (!d.timestamp || d.refundStatus === 'Refunded') return;
      const key = d.timestamp.toDate().toISOString().slice(0, 7);
      if (keyIndex[key]) keyIndex[key].revenue += d.amount || 0;
    });

    return buckets;
  } catch (e) {
    return [];
  }
});

async function getRevenueReportCore_(startDateStr, endDateStr) {
  // A "day" means a day at the gym, in Bangkok time — not UTC, which is what
  // Cloud Functions runs in. Without this a 9am sale lands in the report a day
  // early once the servers' date rolls over ahead of the shop's, and a day the
  // admin typed in by hand never matches the bucket it belongs to.
  const startDate = new Date(`${startDateStr}T00:00:00${GYM_UTC_OFFSET}`);
  const endDate = new Date(`${endDateStr}T23:59:59.999${GYM_UTC_OFFSET}`);
  if (isNaN(startDate.getTime()) || isNaN(endDate.getTime()) || startDate > endDate) {
    throw new Error('ช่วงวันที่ไม่ถูกต้อง');
  }

  const dailyBuckets = {};
  const orderedKeys = [];
  // Walk the date strings themselves so the run of days can't drift with the
  // server's own timezone.
  const cursor = new Date(`${startDateStr}T00:00:00Z`);
  const lastDay = new Date(`${endDateStr}T00:00:00Z`);
  while (cursor <= lastDay) {
    const key = cursor.toISOString().slice(0, 10);
    // expenseCash/expenseTransfer split the day's purchases by how they were
    // paid for, so the table can say which pocket the money came out of.
    // `products` still includes punch-card sales, so the per-day table and its
    // hand-entered overrides keep balancing on the same three columns; `punch`,
    // `membershipNew` and `membershipRenew` say how those columns break down.
    dailyBuckets[key] = { date: key, membership: 0, dayPass: 0, products: 0, membershipCount: 0, dailyTxnCount: 0, expenses: 0, expenseCash: 0, expenseTransfer: 0, cash: 0, transfer: 0,
      membershipNew: 0, membershipRenew: 0, punch: 0 };
    orderedKeys.push(key);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  let totalMembership = 0, totalDayPass = 0, totalProducts = 0, totalTrainerFees = 0, totalExpenses = 0, totalCash = 0, totalTransfer = 0;
  let membershipTxnCount = 0, dailyTxnCount = 0;
  // จำนวน "คน" ที่ซื้อค่าเข้า และจำนวน "ชิ้น" สินค้าที่ขายได้ — นับตาม qty
  // ไม่ใช่ตามจำนวนบิล เพราะบิลเดียวซื้อได้หลายคน/หลายชิ้น
  let dayPassStudent = 0, dayPassAdult = 0, dayPassUnknown = 0, productQty = 0;
  const productRevenueMap = {};
  const trainerFeeMap = {};
  // สมัครใหม่ / ต่ออายุ / บัตรเหมาจ่าย
  let totalMembershipNew = 0, totalMembershipRenew = 0, membershipNewCount = 0, membershipRenewCount = 0;
  let totalPunch = 0, punchSales = 0, punchVisitsSold = 0;
  const newSignupNames = [];

  // When each member was created, for telling an old signup payment from a renewal.
  const createdByName = {}, createdById = {};
  (await db.collection('members').get()).forEach((doc) => {
    const m = doc.data();
    if (!m.createdAt || !m.createdAt.toDate) return;
    const t = m.createdAt.toDate().getTime();
    createdById[doc.id] = [t];
    (createdByName[m.fullName] = createdByName[m.fullName] || []).push(t);
  });

  // 1) Membership renewals/signups — payments collection.
  const paySnap = await db.collection('payments').get();
  paySnap.forEach((doc) => {
    const p = doc.data();
    if (!p.timestamp || p.refundStatus === 'Refunded') return;
    const pDate = p.timestamp.toDate();
    if (pDate < startDate || pDate > endDate) return;
    const pKey = gymDayKey_(pDate);
    const pAmount = p.amount || 0;
    totalMembership += pAmount;
    membershipTxnCount++;
    if (dailyBuckets[pKey]) { dailyBuckets[pKey].membership += pAmount; dailyBuckets[pKey].membershipCount++; }
    if (paymentKind_(p, createdByName, createdById) === 'new') {
      totalMembershipNew += pAmount; membershipNewCount++;
      newSignupNames.push({ date: pKey, name: p.memberName, package: p.package, amount: pAmount });
      if (dailyBuckets[pKey]) dailyBuckets[pKey].membershipNew += pAmount;
    } else {
      totalMembershipRenew += pAmount; membershipRenewCount++;
      if (dailyBuckets[pKey]) dailyBuckets[pKey].membershipRenew += pAmount;
    }
    if ((p.paymentMethod || 'เงินสด') === 'โอนเงิน') {
      totalTransfer += pAmount;
      if (dailyBuckets[pKey]) dailyBuckets[pKey].transfer += pAmount;
    } else {
      totalCash += pAmount;
      if (dailyBuckets[pKey]) dailyBuckets[pKey].cash += pAmount;
    }
  });

  // 2) Daily customers + product sales — dailyPayments collection.
  const dailySnap = await db.collection('dailyPayments').get();
  dailySnap.forEach((doc) => {
    const d = doc.data();
    if (!d.timestamp || d.refundStatus === 'Refunded') return;
    const dDate = d.timestamp.toDate();
    if (dDate < startDate || dDate > endDate) return;
    const dKey = gymDayKey_(dDate);

    let dItems = [];
    try { dItems = d.itemsJson ? JSON.parse(d.itemsJson) : []; } catch (e2) { dItems = []; }
    if (dItems.length === 0) dItems = [{ name: 'ค่าเข้าใช้บริการฟิตเนสรายวัน (Day Pass)', price: d.amount || 0, qty: 1 }];

    dailyTxnCount++;
    if (dailyBuckets[dKey]) dailyBuckets[dKey].dailyTxnCount++;

    let dTrainerFeeAmount = 0;
    dItems.forEach((it) => {
      const lineTotal = (parseFloat(it.price) || 0) * (parseInt(it.qty, 10) || 1);
      if (isTrainerFeeItemName_(it.name)) {
        totalTrainerFees += lineTotal;
        const trainerName = it.name.replace('ค่าเทรนเนอร์: ', '');
        trainerFeeMap[trainerName] = (trainerFeeMap[trainerName] || 0) + lineTotal;
        dTrainerFeeAmount += lineTotal;
      } else if (isDayPassItemName_(it.name) || isDiscountItemName_(it.name)) {
        totalDayPass += lineTotal; // discounts carry a negative price
        if (dailyBuckets[dKey]) dailyBuckets[dKey].dayPass += lineTotal;
        // ส่วนลดไม่ใช่คน จึงไม่นับหัว
        if (isDayPassItemName_(it.name)) {
          const heads = parseInt(it.qty, 10) || 1;
          const kind = dayPassKind_(it.name);
          if (kind === 'student') dayPassStudent += heads;
          else if (kind === 'adult') dayPassAdult += heads;
          else dayPassUnknown += heads;
        }
      } else if (isMembershipItemName_(it.name)) {
        // Signing up on a POS bill is always a new member — renewals never go
        // through the till.
        totalMembership += lineTotal;
        membershipTxnCount++;
        totalMembershipNew += lineTotal; membershipNewCount++;
        const m = /^สมัครสมาชิกรายเดือน - (.+) \((.+)\)$/.exec(it.name || '');
        newSignupNames.push({ date: dKey, name: m ? m[2] : it.name, package: m ? m[1] : '', amount: lineTotal });
        if (dailyBuckets[dKey]) { dailyBuckets[dKey].membership += lineTotal; dailyBuckets[dKey].membershipCount++; dailyBuckets[dKey].membershipNew += lineTotal; }
      } else if (isPunchItemName_(it.name)) {
        totalPunch += lineTotal;
        punchSales++;
        punchVisitsSold += (parseInt(it.punchVisits, 10) || 0) * (parseInt(it.qty, 10) || 1);
        if (dailyBuckets[dKey]) { dailyBuckets[dKey].products += lineTotal; dailyBuckets[dKey].punch += lineTotal; }
      } else {
        totalProducts += lineTotal;
        productQty += (parseInt(it.qty, 10) || 1);
        if (dailyBuckets[dKey]) dailyBuckets[dKey].products += lineTotal;
        if (!productRevenueMap[it.name]) productRevenueMap[it.name] = { qty: 0, revenue: 0 };
        productRevenueMap[it.name].qty += (parseInt(it.qty, 10) || 1);
        productRevenueMap[it.name].revenue += lineTotal;
      }
    });

    const dGymPortion = (d.amount || 0) - dTrainerFeeAmount;
    if ((d.paymentMethod || 'เงินสด') === 'โอนเงิน') {
      totalTransfer += dGymPortion;
      if (dailyBuckets[dKey]) dailyBuckets[dKey].transfer += dGymPortion;
    } else {
      totalCash += dGymPortion;
      if (dailyBuckets[dKey]) dailyBuckets[dKey].cash += dGymPortion;
    }
  });

  // 3) Expenses. Only tallied here — the money is taken out of cash/transfer
  //    in step 5, after any hand-entered figures have been applied, so a
  //    purchase is deducted exactly once whether or not the day was typed in.
  const expensesByDay = {};
  const expenseSnap = await db.collection('expenses').get();
  expenseSnap.forEach((doc) => {
    const e = doc.data();
    if (e.date < startDateStr || e.date > endDateStr) return;
    const eAmount = e.amount || 0;
    totalExpenses += eAmount;
    if (dailyBuckets[e.date]) dailyBuckets[e.date].expenses += eAmount;

    // Blank counts as โอนเงิน, matching the original expensePaymentMethod_().
    const paidByTransfer = ((e.paymentMethod || '').toString().trim() || 'โอนเงิน') === 'โอนเงิน';
    if (!expensesByDay[e.date]) expensesByDay[e.date] = { cash: 0, transfer: 0 };
    expensesByDay[e.date][paidByTransfer ? 'transfer' : 'cash'] += eAmount;
    if (dailyBuckets[e.date]) dailyBuckets[e.date][paidByTransfer ? 'expenseTransfer' : 'expenseCash'] += eAmount;
  });

  // 3b) Monthly overheads (rent, water, electricity). Kept out of both the
  //     expenses total and the cash/transfer figures on purpose — the owner
  //     tracks these separately and only wants them off the bottom line.
  let totalMonthlyBills = 0;
  const monthlyBillSnap = await db.collection('monthlyBills').get();
  monthlyBillSnap.forEach((doc) => {
    const b = doc.data();
    if (b.date < startDateStr || b.date > endDateStr) return;
    totalMonthlyBills += b.amount || 0;
  });

  // 4) Manual per-day overrides.
  const overriddenDays = [];
  const overrideSnap = await db.collection('dailyPaymentOverrides').get();
  overrideSnap.forEach((doc) => {
    const oKey = doc.id;
    if (oKey < startDateStr || oKey > endDateStr || !dailyBuckets[oKey]) return;
    const o = doc.data();

    // Keep what the bills actually add up to, so the UI can show the admin how
    // far the hand-entered figure drifts from reality.
    const autoMembership = dailyBuckets[oKey].membership;
    const autoDayPass = dailyBuckets[oKey].dayPass;
    const autoProducts = dailyBuckets[oKey].products;
    const autoCash = dailyBuckets[oKey].cash;
    const autoTransfer = dailyBuckets[oKey].transfer;

    const ob = dailyBuckets[oKey];
    totalCash -= ob.cash;
    totalTransfer -= ob.transfer;
    totalMembership -= ob.membership;
    totalMembershipNew -= ob.membershipNew;
    totalMembershipRenew -= ob.membershipRenew;
    totalDayPass -= ob.dayPass;
    totalProducts -= (ob.products - ob.punch); // the bucket's products column carries punch too
    totalPunch -= ob.punch;

    ob.cash = o.cash || 0;
    ob.transfer = o.transfer || 0;
    const hasFullOverride = o.membership !== '' && o.membership !== undefined && o.membership !== null;
    if (hasFullOverride) {
      ob.membership = o.membership || 0;
      ob.dayPass = o.dayPass || 0;
      ob.products = o.products || 0;
      // A typed-in day only has the three totals, so its split is unknown:
      // the membership figure is reported apart, and punch sales sit in products.
      ob.membershipNew = 0;
      ob.membershipRenew = 0;
      ob.membershipUnsplit = ob.membership;
      ob.punch = 0;
    }
    ob.cashTransferOverridden = true;

    totalCash += ob.cash;
    totalTransfer += ob.transfer;
    totalMembership += ob.membership;
    totalMembershipNew += ob.membershipNew;
    totalMembershipRenew += ob.membershipRenew;
    totalDayPass += ob.dayPass;
    totalProducts += (ob.products - ob.punch);
    totalPunch += ob.punch;

    overriddenDays.push({
      date: oKey,
      autoTotal: autoMembership + autoDayPass + autoProducts,
      autoCash, autoTransfer,
      shownTotal: dailyBuckets[oKey].membership + dailyBuckets[oKey].dayPass + dailyBuckets[oKey].products,
      shownCash: dailyBuckets[oKey].cash,
      shownTransfer: dailyBuckets[oKey].transfer,
      // How far this day's cash+transfer is from the money that should be left
      // (its takings minus its purchases). Anything other than 0 means the
      // month's cash/transfer totals can't tie out, so the UI surfaces it.
      cashBalanceDiff: Math.round((
        (dailyBuckets[oKey].cash + dailyBuckets[oKey].transfer)
        - (dailyBuckets[oKey].membership + dailyBuckets[oKey].dayPass + dailyBuckets[oKey].products - (dailyBuckets[oKey].expenses || 0))
      ) * 100) / 100,
      updatedBy: (o.updatedBy || '').toString(),
      updatedAt: o.updatedAt && o.updatedAt.toDate ? o.updatedAt.toDate().toISOString().slice(0, 16).replace('T', ' ') : ''
    });
  });
  overriddenDays.sort((a, b) => (a.date < b.date ? -1 : 1));

  // 5) Take the day's purchases out of cash/transfer, so those two add up to
  //    the money actually left on hand rather than the gross takings.
  //
  //    Skipped for hand-entered days: there the admin types what is left after
  //    paying for things (the edit form balances the two fields against
  //    revenue minus that day's expenses), so subtracting again would count
  //    every purchase twice.
  const handEnteredDays = new Set(overriddenDays.map((d) => d.date));
  for (const [dateKey, spent] of Object.entries(expensesByDay)) {
    if (handEnteredDays.has(dateKey)) continue;
    totalCash -= spent.cash;
    totalTransfer -= spent.transfer;
    if (dailyBuckets[dateKey]) {
      dailyBuckets[dateKey].cash -= spent.cash;
      dailyBuckets[dateKey].transfer -= spent.transfer;
    }
  }

  const breakdown = orderedKeys.map((k) => dailyBuckets[k]);
  const topProducts = Object.keys(productRevenueMap).map((name) => ({ name, qty: productRevenueMap[name].qty, revenue: productRevenueMap[name].revenue })).sort((a, b) => b.revenue - a.revenue);
  const trainerFeeBreakdown = Object.keys(trainerFeeMap).map((name) => ({ name, amount: trainerFeeMap[name] })).sort((a, b) => b.amount - a.amount);

  return {
    startDate: startDateStr, endDate: endDateStr,
    totals: {
      membership: totalMembership, dayPass: totalDayPass, products: totalProducts,
      grandTotal: totalMembership + totalDayPass + totalProducts + totalPunch,
      membershipCount: membershipTxnCount, dailyCount: dailyTxnCount,
      // สมาชิกรายเดือน แยกสมัครใหม่กับต่ออายุ — membershipOther คือวันที่พิมพ์ยอดเอง แยกไม่ได้
      membershipNew: totalMembershipNew, membershipRenew: totalMembershipRenew,
      membershipOther: Math.round((totalMembership - totalMembershipNew - totalMembershipRenew) * 100) / 100,
      membershipNewCount, membershipRenewCount,
      punch: totalPunch, punchSales, punchVisitsSold,
      // จำนวนคนที่ซื้อค่าเข้า แยกตามราคา และจำนวนชิ้นสินค้าที่ขายได้
      dayPassStudent, dayPassAdult, dayPassUnknown,
      dayPassPeople: dayPassStudent + dayPassAdult + dayPassUnknown,
      productQty,
      expenses: totalExpenses,
      monthlyBills: totalMonthlyBills,
      netProfit: (totalMembership + totalDayPass + totalProducts + totalPunch) - totalExpenses - totalMonthlyBills,
      cash: totalCash, transfer: totalTransfer
    },
    breakdown, topProducts, overriddenDays, newSignups: newSignupNames.sort((a, b) => (a.date < b.date ? -1 : 1)),
    trainerFees: { total: totalTrainerFees, breakdown: trainerFeeBreakdown }
  };
}

exports.getRevenueReport = onCall(async (request) => {
  requireAuth(request, 'admin');
  const { startDateStr, endDateStr } = request.data || {};
  return getRevenueReportCore_(startDateStr, endDateStr);
});

module.exports.getRevenueReportCore_ = getRevenueReportCore_;

exports.getDashboardStats = onCall(async (request) => {
  requireAuth(request, 'admin');
  try {
    const memberSnap = await db.collection('members').get();
    let total = 0, active = 0;
    memberSnap.forEach((doc) => {
      const m = doc.data();
      if (isStaff_(m)) return; // staff accounts are not members, so in neither count
      total++;
      const status = m.status || 'Active';
      // กฎเดียวกับหน้าเช็คอิน — ใช้ได้ถึงสิ้นวันของวันหมดอายุ
      if (status === 'Active' && !isExpired_(m.expiryDate)) active++;
    });

    const logSnap = await db.collection('checkinLogs').orderBy('timestamp', 'desc').limit(15).get();
    const logs = logSnap.docs.map((doc) => {
      const l = doc.data();
      const ts = l.timestamp ? l.timestamp.toDate() : null;
      return {
        time: ts ? gymTimeStr_(ts) : '',
        date: ts ? gymDayKey_(ts) : '',
        dayLabel: ts ? gymDayLabel_(ts) : '',
        name: l.name, uid: l.fingerprintId, status: l.status, details: l.details
      };
    });

    return { total, active, logs };
  } catch (e) {
    return { total: 0, active: 0, logs: [] };
  }
});

exports.getLatestCheckIn = onCall(async (request) => {
  requireAuth(request, 'admin');
  try {
    const snap = await db.collection('checkinLogs').orderBy('timestamp', 'desc').limit(1).get();
    if (snap.empty) return null;
    const doc = snap.docs[0];
    const l = doc.data();
    const tsDate = l.timestamp ? l.timestamp.toDate() : new Date();

    const result = {
      logDocId: doc.id, timestamp: tsDate.getTime(), timeStr: gymTimeStr_(tsDate), dayLabel: gymDayLabel_(tsDate),
      name: l.name, fingerprintId: l.fingerprintId, status: l.status, details: l.details
    };

    if (result.status === 'SUCCESS' && result.fingerprintId) {
      const memberSnap = await db.collection('members').where('fingerprintId', '==', result.fingerprintId).limit(1).get();
      if (!memberSnap.empty) {
        const m = memberSnap.docs[0].data();
        result.package = m.package;
        result.expiryDate = isStaff_(m) ? '' : (m.expiryDate || '');
        result.checkInCount = m.checkInCount || 0;
        const daysLeft = daysUntil_(m.expiryDate);
        result.daysLeft = daysLeft;
        result.nearExpiry = daysLeft !== null && daysLeft >= 0 && daysLeft <= config.EXPIRY_ALERT_DAYS;
      }
    }
    return result;
  } catch (e) {
    return null;
  }
});
