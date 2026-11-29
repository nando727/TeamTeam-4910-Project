const db = require('../db');
const { adjustPoints } = require('../points/store');

function cancellationReason(order) {
  if (order.cancelledAt) return 'This purchase has already been cancelled.';
  if (!order.withinWindow) return 'The 24-hour cancellation window has ended.';
  if (!order.isMember) return 'You must still belong to this sponsor to cancel and receive the points refund.';
  return null;
}

async function findPurchase(driverId, purchaseId) {
  const rows = await db.query(
    `SELECT p.id, p.description AS item, p.sponsor_id AS sponsorId, s.name AS sponsorName,
       p.purchased_at AS purchasedAt, p.points_spent AS points, p.amount_cents AS amountCents,
       DATE_ADD(p.purchased_at, INTERVAL 24 HOUR) AS cancellationDeadline,
       p.purchased_at > DATE_SUB(CURRENT_TIMESTAMP, INTERVAL 24 HOUR) AS withinWindow,
       EXISTS(SELECT 1 FROM driver_sponsors ds WHERE ds.driver_id = p.driver_id AND ds.sponsor_id = p.sponsor_id) AS isMember,
       c.cancelled_at AS cancelledAt, c.refunded_points AS refundedPoints
     FROM purchases p JOIN sponsors s ON s.id = p.sponsor_id
     LEFT JOIN purchase_cancellations c ON c.purchase_id = p.id
     WHERE p.id = ? AND p.driver_id = ?`, [purchaseId, driverId]
  );
  return rows[0] || null;
}

function refusal(message, status = 409) {
  return Object.assign(new Error(message), { status });
}

async function cancelPurchase(driverId, purchaseId) {
  const conn = await db.pool.getConnection();
  try {
    await conn.beginTransaction();
    // Serialize cancellations of this purchase, including concurrent requests.
    const [orders] = await conn.execute(
      `SELECT id, sponsor_id AS sponsorId, points_spent AS points,
         purchased_at > DATE_SUB(CURRENT_TIMESTAMP, INTERVAL 24 HOUR) AS withinWindow
       FROM purchases WHERE id = ? AND driver_id = ? FOR UPDATE`, [purchaseId, driverId]
    );
    if (!orders.length) throw refusal('Purchase not found.', 404);
    const order = orders[0];
    const [cancelled] = await conn.execute('SELECT purchase_id FROM purchase_cancellations WHERE purchase_id = ? FOR UPDATE', [purchaseId]);
    if (cancelled.length) throw refusal('This purchase has already been cancelled. No additional points were refunded.');
    if (!order.withinWindow) throw refusal('The 24-hour cancellation window has ended. Nothing was cancelled.');
    const [members] = await conn.execute(
      'SELECT point_balance FROM driver_sponsors WHERE driver_id = ? AND sponsor_id = ? FOR UPDATE', [driverId, order.sponsorId]
    );
    if (!members.length) throw refusal('You no longer belong to this sponsor. Nothing was cancelled or refunded.');
    const refund = Number(order.points);
    if (!Number.isInteger(refund) || refund < 0) throw refusal('This purchase has an invalid point cost. Nothing was cancelled.');
    if (refund) await adjustPoints({ conn, driverId, sponsorId: order.sponsorId, userId: driverId,
      amount: refund, reason: `Refund for cancelled purchase #${purchaseId}` });
    await conn.execute('INSERT INTO purchase_cancellations (purchase_id, refunded_points) VALUES (?, ?)', [purchaseId, refund]);
    await conn.commit();
    return { refundedPoints: refund };
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }
}

module.exports = { findPurchase, cancellationReason, cancelPurchase };
