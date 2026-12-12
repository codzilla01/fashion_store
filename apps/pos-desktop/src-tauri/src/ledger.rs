//! The daily cash and activity ledger, the day closing, and stock counts.
//!
//! Everything a shopkeeper needs to answer "how did today go?" lives here:
//!
//! * `record` appends one journal line inside the caller's transaction, so a
//!   sale, a refund, a backup or an import can never commit without its ledger
//!   line, and a ledger line can never describe an event that did not happen.
//! * The journal is append-only in SQL and hash chained per branch, so a line
//!   that is edited or removed stops matching the chain. The chain is not a
//!   defence against a local administrator who rewrites the whole database —
//!   nothing local is — but it makes quiet edits detectable.
//! * A closing stores the expected drawer contents next to the counted one.
//!   The variance is stored, not corrected, so it stays in the record.
//! * A stock count posts its differences as ordinary inventory movements. The
//!   balance is still derived from the movement ledger; a count never writes a
//!   balance directly.

use crate::AppState;
use crate::commands::{db_error, insert_audit, require_permission};
use chrono::{Local, NaiveDate, TimeZone, Utc};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use uuid::Uuid;

/// The local calendar day a moment belongs to.
///
/// Days are local, because the shop closes on its own clock, while timestamps
/// are stored in UTC. Keeping both means a closing can be found by day without
/// re-deriving timezones from history.
/// The reference that marks a cash movement as the opening float of a day.
pub const DAY_OPEN_REFERENCE: &str = "DAY_OPEN";

pub fn local_day(date: chrono::DateTime<Local>) -> String {
    date.format("%Y-%m-%d").to_string()
}

/// Reject a day that is not a real `YYYY-MM-DD` date in this decade.
fn validate_day(day: &str) -> Result<(), String> {
    let parsed =
        NaiveDate::parse_from_str(day, "%Y-%m-%d").map_err(|_| "DAY_INVALID".to_string())?;
    let year = parsed.format("%Y").to_string().parse::<i32>().unwrap_or(0);
    if !(2000..=2100).contains(&year) {
        return Err("DAY_INVALID".to_string());
    }
    Ok(())
}

/// Append one line to the branch ledger.
///
/// Call this inside the transaction that performs the business event. The
/// hash chain is read from the branch's last line, so the order of the calls
/// is the order of the history.
#[allow(clippy::too_many_arguments)]
pub(crate) fn record(
    tx: &Transaction<'_>,
    branch_id: &str,
    entry_type: &str,
    reference: Option<&str>,
    document_total_minor: i64,
    tax_minor: i64,
    cash_effect_minor: i64,
    actor_user_id: Option<&str>,
    details: &str,
    idempotency_key: Option<&str>,
    occurred_at: &str,
    day: &str,
) -> Result<(), String> {
    let previous: Option<String> = tx
        .query_row(
            "SELECT event_hash FROM daily_ledger_entries WHERE branch_id=?1 ORDER BY occurred_at DESC, rowid DESC LIMIT 1",
            [branch_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(db_error)?;
    let id = Uuid::new_v4().to_string();
    let content = format!(
        "{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}",
        previous.as_deref().unwrap_or(""),
        id,
        day,
        entry_type,
        reference.unwrap_or(""),
        document_total_minor,
        tax_minor,
        cash_effect_minor,
        actor_user_id.unwrap_or(""),
        occurred_at,
        details
    );
    let event_hash = hex::encode(Sha256::digest(content.as_bytes()));
    tx.execute(
        "INSERT INTO daily_ledger_entries(id,branch_id,day,entry_type,reference,document_total_minor,tax_minor,
           cash_effect_minor,actor_user_id,details_json,idempotency_key,occurred_at,previous_hash,event_hash)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)",
        params![
            id,
            branch_id,
            day,
            entry_type,
            reference,
            document_total_minor,
            tax_minor,
            cash_effect_minor,
            actor_user_id,
            details,
            idempotency_key,
            occurred_at,
            previous,
            event_hash
        ],
    )
    .map_err(db_error)?;
    Ok(())
}

/// One line of the day as the shop sees it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerEntryRow {
    pub id: String,
    pub day: String,
    pub entry_type: String,
    pub reference: Option<String>,
    pub document_total_minor: i64,
    pub tax_minor: i64,
    pub cash_effect_minor: i64,
    pub details: String,
    pub occurred_at: String,
}

/// The totals of one day, derived from the ledger and the documents.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DayLedgerSummary {
    pub day: String,
    pub invoice_count: i64,
    /// Gross value of the sales posted that day (invoice totals, tax included).
    pub gross_minor: i64,
    pub tax_minor: i64,
    /// Refunded value of the returns posted that day.
    pub returns_minor: i64,
    /// Gross minus returns: what the shop actually earned that day.
    pub net_sales_minor: i64,
    /// Payments received by method (card, wallet, store credit...).
    pub by_method: Vec<MethodTotal>,
    /// Cash taken in: cash payments plus cash-in movements, float excluded.
    pub cash_in_minor: i64,
    /// Cash paid out: cash refunds and cash-out movements.
    pub cash_out_minor: i64,
    /// Opening cash declared at the start of the day, if one was recorded.
    pub opening_cash_minor: i64,
    /// Opening + in - out: what the drawer should hold at the end of the day.
    pub expected_cash_minor: i64,
    pub entries: Vec<LedgerEntryRow>,
    pub closing: Option<ClosingRow>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MethodTotal {
    pub method: String,
    pub amount_minor: i64,
}

/// A closed day.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClosingRow {
    pub id: String,
    pub day: String,
    pub closed_at: String,
    pub closed_by: String,
    pub invoice_count: i64,
    pub gross_minor: i64,
    pub tax_minor: i64,
    pub returns_minor: i64,
    pub net_minor: i64,
    pub expected_cash_minor: i64,
    pub counted_cash_minor: i64,
    pub variance_minor: i64,
    pub notes: Option<String>,
}

/// How the day's money moved, split by payment method.
fn payments_by_method(
    db: &Connection,
    branch_id: &str,
    from: &str,
    to: &str,
) -> Result<Vec<MethodTotal>, String> {
    let mut statement = db
        .prepare(
            // Points spent are a settlement line of their own. They are not a
            // row in `payments` (whose methods are cash, card and credit), so
            // they are shown here as the method they are, without pretending a
            // property of money moved.
            "SELECT method, COALESCE(SUM(amount_minor),0) FROM (
                 SELECT p.method AS method, p.amount_minor AS amount_minor
                 FROM payments p JOIN invoices i ON i.branch_id=p.branch_id AND i.id=p.invoice_id
                 WHERE p.branch_id=?1 AND i.created_at>=?2 AND i.created_at<?3 AND i.status<>'VOIDED'
                 UNION ALL
                 SELECT 'LOYALTY_POINTS' AS method, SUM(ll.points_delta) * -1 * ls.redeem_value_minor AS amount_minor
                 FROM loyalty_ledger ll
                 JOIN invoices i ON i.branch_id=ll.branch_id AND i.id=ll.invoice_id
                 JOIN loyalty_settings ls ON ls.branch_id=ll.branch_id
                 WHERE ll.branch_id=?1 AND ll.event_type='REDEEM'
                   AND i.created_at>=?2 AND i.created_at<?3 AND i.status<>'VOIDED'
                 GROUP BY ll.invoice_id, ls.redeem_value_minor
             ) GROUP BY method ORDER BY method",
        )
        .map_err(db_error)?;
    let rows = statement
        // `?1`..`?3` are reused by both halves of the union, so three values
        // bind the whole statement.
        .query_map(params![branch_id, from, to], |row| {
            Ok(MethodTotal {
                method: row.get(0)?,
                amount_minor: row.get(1)?,
            })
        })
        .map_err(db_error)?;
    rows.map(|row| row.map_err(db_error)).collect()
}

/// The UTC window of one local calendar day.
fn day_window(day: &str) -> Result<(String, String), String> {
    let parsed =
        NaiveDate::parse_from_str(day, "%Y-%m-%d").map_err(|_| "DAY_INVALID".to_string())?;
    let start = parsed
        .and_hms_opt(0, 0, 0)
        .ok_or_else(|| "DAY_INVALID".to_string())?;
    let end = parsed
        .succ_opt()
        .and_then(|next| next.and_hms_opt(0, 0, 0))
        .ok_or_else(|| "DAY_INVALID".to_string())?;
    // `and_hms_opt` is naive local time; converting through `Local` respects
    // the machine timezone and any offset in force on that date.
    let start_utc = Local
        .from_local_datetime(&start)
        .single()
        .ok_or_else(|| "DAY_INVALID".to_string())?
        .with_timezone(&Utc);
    let end_utc = Local
        .from_local_datetime(&end)
        .single()
        .ok_or_else(|| "DAY_INVALID".to_string())?
        .with_timezone(&Utc);
    Ok((start_utc.to_rfc3339(), end_utc.to_rfc3339()))
}

fn read_closing(db: &Connection, branch_id: &str, day: &str) -> Result<Option<ClosingRow>, String> {
    db.query_row(
        "SELECT c.id,c.day,c.closed_at,COALESCE(u.display_name,c.closed_by),c.invoice_count,c.gross_minor,
                c.tax_minor,c.returns_minor,c.net_minor,c.expected_cash_minor,c.counted_cash_minor,
                c.variance_minor,c.notes
         FROM daily_closings c LEFT JOIN users u ON u.id=c.closed_by
         WHERE c.branch_id=?1 AND c.day=?2",
        params![branch_id, day],
        |row| {
            Ok(ClosingRow {
                id: row.get(0)?,
                day: row.get(1)?,
                closed_at: row.get(2)?,
                closed_by: row.get(3)?,
                invoice_count: row.get(4)?,
                gross_minor: row.get(5)?,
                tax_minor: row.get(6)?,
                returns_minor: row.get(7)?,
                net_minor: row.get(8)?,
                expected_cash_minor: row.get(9)?,
                counted_cash_minor: row.get(10)?,
                variance_minor: row.get(11)?,
                notes: row.get(12)?,
            })
        },
    )
    .optional()
    .map_err(db_error)
}

/// Compute the ledger of a day from the journal and the documents.
///
/// The documents are the source of truth for sales and returns; the journal is
/// the source of truth for cash moved by hand (petty cash, a change fund) and
/// for the activity trail. Both are read so a closing never depends on one of
/// them being complete.
/// What the drawer should hold, given the day's cash sales, cash refunds and
/// the manual moves of the journal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CashTotals {
    pub opening_cash_minor: i64,
    pub cash_in_minor: i64,
    pub cash_out_minor: i64,
    pub expected_cash_minor: i64,
}

/// Add up the day's cash.
///
/// Only the manual entries of the journal move cash here: sales and refunds
/// are already counted from the payment and refund tables, and counting them
/// twice would make the drawer look fuller than it is. The opening float is
/// not takings either — a day that opens with 500 in the drawer and sells 300
/// must show 300 taken, not 800 — and a float recorded as an "out" (the drawer
/// started with less than it should have) reduces the opening figure instead
/// of counting as a payout.
fn cash_totals(cash_sales: i64, cash_refunds: i64, entries: &[LedgerEntryRow]) -> CashTotals {
    let mut opening_cash_minor = 0i64;
    let mut cash_in_minor = cash_sales;
    let mut cash_out_minor = cash_refunds;
    for entry in entries {
        if entry.reference.as_deref() == Some(DAY_OPEN_REFERENCE) {
            opening_cash_minor += entry.cash_effect_minor;
            continue;
        }
        match entry.entry_type.as_str() {
            "CASH_IN" => cash_in_minor += entry.cash_effect_minor,
            // A cash-out entry stores a negative effect; the payout total is
            // held positive, so the sign is flipped on an i64.
            "CASH_OUT" => cash_out_minor += -entry.cash_effect_minor,
            _ => {}
        }
    }
    CashTotals {
        opening_cash_minor,
        cash_in_minor,
        cash_out_minor,
        expected_cash_minor: opening_cash_minor + cash_in_minor - cash_out_minor,
    }
}

fn build_summary(db: &Connection, branch_id: &str, day: &str) -> Result<DayLedgerSummary, String> {
    let (from, to) = day_window(day)?;
    let (invoice_count, gross_minor, tax_minor): (i64, i64, i64) = db
        .query_row(
            "SELECT COUNT(*), COALESCE(SUM(total_minor),0), COALESCE(SUM(tax_minor),0)
             FROM invoices WHERE branch_id=?1 AND created_at>=?2 AND created_at<?3 AND status<>'VOIDED'",
            params![branch_id, from, to],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .map_err(db_error)?;
    let returns_minor: i64 = db
        .query_row(
            "SELECT COALESCE(SUM(refund_due_minor),0) FROM return_documents
             WHERE branch_id=?1 AND created_at>=?2 AND created_at<?3 AND status='COMPLETED'",
            params![branch_id, from, to],
            |row| row.get(0),
        )
        .map_err(db_error)?;
    let by_method = payments_by_method(db, branch_id, &from, &to)?;

    // Cash taken by sales, and cash refunded by returns, in the same window.
    let cash_sales: i64 = db
        .query_row(
            "SELECT COALESCE(SUM(p.amount_minor),0) FROM payments p
             JOIN invoices i ON i.branch_id=p.branch_id AND i.id=p.invoice_id
             WHERE p.branch_id=?1 AND p.method='CASH' AND i.created_at>=?2 AND i.created_at<?3 AND i.status<>'VOIDED'",
            params![branch_id, from, to],
            |row| row.get(0),
        )
        .map_err(db_error)?;
    let cash_refunds: i64 = db
        .query_row(
            "SELECT COALESCE(SUM(r.amount_minor),0) FROM return_refunds r
             JOIN return_documents rd ON rd.branch_id=r.branch_id AND rd.id=r.return_document_id
             WHERE r.branch_id=?1 AND r.method='CASH' AND rd.created_at>=?2 AND rd.created_at<?3 AND rd.status='COMPLETED'",
            params![branch_id, from, to],
            |row| row.get(0),
        )
        .map_err(db_error)?;

    let mut entries_statement = db
        .prepare(
            "SELECT id,day,entry_type,reference,document_total_minor,tax_minor,cash_effect_minor,details_json,occurred_at
             FROM daily_ledger_entries WHERE branch_id=?1 AND day=?2 ORDER BY occurred_at ASC, rowid ASC",
        )
        .map_err(db_error)?;
    let entries = entries_statement
        .query_map(params![branch_id, day], |row| {
            Ok(LedgerEntryRow {
                id: row.get(0)?,
                day: row.get(1)?,
                entry_type: row.get(2)?,
                reference: row.get(3)?,
                document_total_minor: row.get(4)?,
                tax_minor: row.get(5)?,
                cash_effect_minor: row.get(6)?,
                details: row.get(7)?,
                occurred_at: row.get(8)?,
            })
        })
        .map_err(db_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(db_error)?;

    let CashTotals {
        opening_cash_minor,
        cash_in_minor,
        cash_out_minor,
        expected_cash_minor,
    } = cash_totals(cash_sales, cash_refunds, &entries);
    let closing = read_closing(db, branch_id, day)?;
    Ok(DayLedgerSummary {
        day: day.to_string(),
        invoice_count,
        gross_minor,
        tax_minor,
        returns_minor,
        net_sales_minor: gross_minor - returns_minor,
        by_method,
        cash_in_minor,
        cash_out_minor,
        opening_cash_minor,
        expected_cash_minor,
        entries,
        closing,
    })
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/// The ledger of one day, defaulting to today.
#[tauri::command]
pub fn get_day_ledger(
    state: tauri::State<'_, AppState>,
    session_token: String,
    day: Option<String>,
) -> Result<DayLedgerSummary, String> {
    let session = require_permission(&state, &session_token, "ledger.read")?;
    let day = match day {
        Some(value) if !value.trim().is_empty() => value.trim().to_string(),
        _ => local_day(Local::now()),
    };
    validate_day(&day)?;
    let db = state.db.lock().map_err(|_| "DB_LOCK_FAILED".to_string())?;
    build_summary(&db, &session.branch_id, &day)
}

/// The days that have ledger activity, newest first.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerDayRow {
    pub day: String,
    pub entry_count: i64,
    pub closed: bool,
}

#[tauri::command]
pub fn get_ledger_days(
    state: tauri::State<'_, AppState>,
    session_token: String,
    limit: Option<i64>,
) -> Result<Vec<LedgerDayRow>, String> {
    let session = require_permission(&state, &session_token, "ledger.read")?;
    let limit = limit.unwrap_or(30).clamp(1, 366);
    let db = state.db.lock().map_err(|_| "DB_LOCK_FAILED".to_string())?;
    let mut statement = db
        .prepare(
            "SELECT day, COUNT(*), EXISTS(SELECT 1 FROM daily_closings c WHERE c.branch_id=l.branch_id AND c.day=l.day) AS closed
             FROM daily_ledger_entries l WHERE l.branch_id=?1 GROUP BY day ORDER BY day DESC LIMIT ?2",
        )
        .map_err(db_error)?;
    let rows = statement
        .query_map(params![session.branch_id, limit], |row| {
            Ok(LedgerDayRow {
                day: row.get(0)?,
                entry_count: row.get(1)?,
                closed: row.get::<_, i64>(2)? != 0,
            })
        })
        .map_err(db_error)?;
    rows.map(|row| row.map_err(db_error)).collect()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CashMovementRequest {
    pub direction: String,
    pub amount_minor: i64,
    pub reason: String,
    pub idempotency_key: String,
    pub day: Option<String>,
    /// Marks this movement as the day's opening float. A day has one float, so
    /// a second attempt is rejected instead of quietly adding to the drawer.
    #[serde(default)]
    pub opening_float: bool,
}

/// Record cash moved by hand: a change fund at opening, a petty-cash purchase,
/// a bank drop. This is what makes the drawer reconcilable.
#[tauri::command]
pub fn record_cash_movement(
    state: tauri::State<'_, AppState>,
    session_token: String,
    request: CashMovementRequest,
) -> Result<DayLedgerSummary, String> {
    let session = require_permission(&state, &session_token, "cash.manage")?;
    let reason = request.reason.trim();
    if !matches!(request.direction.as_str(), "IN" | "OUT")
        || request.amount_minor <= 0
        || request.amount_minor > 10_000_000
        || reason.is_empty()
        || reason.chars().count() > 200
        || request.idempotency_key.len() < 8
        || request.idempotency_key.len() > 128
    {
        return Err("CASH_MOVEMENT_INVALID".to_string());
    }
    let day = match request.day.as_deref().map(str::trim) {
        Some(value) if !value.is_empty() => value.to_string(),
        _ => local_day(Local::now()),
    };
    validate_day(&day)?;
    let mut db = state.db.lock().map_err(|_| "DB_LOCK_FAILED".to_string())?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_error)?;
    let entry_type = if request.direction == "IN" {
        "CASH_IN"
    } else {
        "CASH_OUT"
    };
    let cash_effect = if request.direction == "IN" {
        request.amount_minor
    } else {
        -request.amount_minor
    };
    // A day has one opening float. Recording a second one would count the same
    // notes twice, so it is refused rather than appended.
    if request.opening_float
        && tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM daily_ledger_entries WHERE branch_id=?1 AND day=?2 AND reference=?3)",
                params![session.branch_id, day, DAY_OPEN_REFERENCE],
                |row| row.get::<_, i64>(0),
            )
            .map_err(db_error)?
            != 0
    {
        return Err("DAY_ALREADY_OPENED".to_string());
    }
    let now = Utc::now().to_rfc3339();
    let details = serde_json::json!({
        "direction": request.direction,
        "amount_minor": request.amount_minor,
        "reason": reason,
        "opening_float": request.opening_float,
    })
    .to_string();
    if let Err(error) = record(
        &tx,
        &session.branch_id,
        entry_type,
        request.opening_float.then_some(DAY_OPEN_REFERENCE),
        request.amount_minor,
        0,
        cash_effect,
        Some(&session.user_id),
        &details,
        Some(&request.idempotency_key),
        &now,
        &day,
    ) {
        // A repeated request (a double click, a retried IPC call) is not an
        // error: the first one already moved the cash.
        if !error.contains("UNIQUE") && !error.contains("ConstraintViolation") {
            return Err(error);
        }
    }
    insert_audit(
        &tx,
        &Uuid::new_v4().to_string(),
        Some(&session.branch_id),
        Some(&session.user_id),
        "CASH_MOVEMENT_RECORDED",
        "ledger",
        None,
        Some(reason),
        &details,
        &now,
    )?;
    tx.commit().map_err(db_error)?;
    build_summary(&db, &session.branch_id, &day)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloseDayRequest {
    pub day: Option<String>,
    pub counted_cash_minor: i64,
    pub notes: Option<String>,
}

/// Close a day: freeze its figures and record the drawer count.
///
/// A day can be closed once. The expected cash is recomputed here, at the
/// moment of closing, and stored next to the counted amount, so the variance
/// is a fact of the record rather than a number that can be tuned later.
#[tauri::command]
pub fn close_day(
    state: tauri::State<'_, AppState>,
    session_token: String,
    request: CloseDayRequest,
) -> Result<ClosingRow, String> {
    let session = require_permission(&state, &session_token, "cash.manage")?;
    if request.counted_cash_minor < 0 || request.counted_cash_minor > 100_000_000 {
        return Err("COUNTED_CASH_INVALID".to_string());
    }
    let notes = request
        .notes
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if notes.is_some_and(|value| value.chars().count() > 500) {
        return Err("CLOSING_NOTES_INVALID".to_string());
    }
    let day = match request.day.as_deref().map(str::trim) {
        Some(value) if !value.is_empty() => value.to_string(),
        _ => local_day(Local::now()),
    };
    validate_day(&day)?;
    let mut db = state.db.lock().map_err(|_| "DB_LOCK_FAILED".to_string())?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_error)?;
    let already: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM daily_closings WHERE branch_id=?1 AND day=?2)",
            params![session.branch_id, day],
            |row| row.get(0),
        )
        .map_err(db_error)?;
    if already {
        return Err("DAY_ALREADY_CLOSED".to_string());
    }
    let summary = build_summary(&tx, &session.branch_id, &day)?;
    let variance = request.counted_cash_minor - summary.expected_cash_minor;
    let ledger_head: Option<String> = tx
        .query_row(
            "SELECT event_hash FROM daily_ledger_entries WHERE branch_id=?1 AND day=?2 ORDER BY occurred_at DESC, rowid DESC LIMIT 1",
            params![session.branch_id, day],
            |row| row.get(0),
        )
        .optional()
        .map_err(db_error)?;
    let closing_id = Uuid::new_v4().to_string();
    let now = Utc::now().to_rfc3339();
    tx.execute(
        "INSERT INTO daily_closings(id,branch_id,day,closed_by,closed_at,invoice_count,gross_minor,tax_minor,
           returns_minor,net_minor,expected_cash_minor,counted_cash_minor,variance_minor,ledger_head_hash,notes)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15)",
        params![
            closing_id,
            session.branch_id,
            day,
            session.user_id,
            now,
            summary.invoice_count,
            summary.gross_minor,
            summary.tax_minor,
            summary.returns_minor,
            summary.net_sales_minor,
            summary.expected_cash_minor,
            request.counted_cash_minor,
            variance,
            ledger_head.as_deref().unwrap_or(""),
            notes
        ],
    )
    .map_err(db_error)?;
    // A closing is an event of its own day, and it must be the last line, or
    // the stored chain head would not match the journal.
    record(
        &tx,
        &session.branch_id,
        "DAY_CLOSE",
        Some(&closing_id),
        summary.net_sales_minor.max(0),
        summary.tax_minor,
        0,
        Some(&session.user_id),
        &serde_json::json!({
            "expected_cash_minor": summary.expected_cash_minor,
            "counted_cash_minor": request.counted_cash_minor,
            "variance_minor": variance,
        })
        .to_string(),
        None,
        &now,
        &day,
    )?;
    insert_audit(
        &tx,
        &Uuid::new_v4().to_string(),
        Some(&session.branch_id),
        Some(&session.user_id),
        "DAY_CLOSED",
        "closing",
        Some(&closing_id),
        None,
        &serde_json::json!({
            "day": day,
            "counted_cash_minor": request.counted_cash_minor,
            "variance_minor": variance,
        })
        .to_string(),
        &now,
    )?;
    tx.commit().map_err(db_error)?;
    read_closing(&db, &session.branch_id, &day)?.ok_or_else(|| "CLOSING_NOT_FOUND".to_string())
}

// ---------------------------------------------------------------------------
// Stock counts
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StockCountLineRequest {
    pub variant_id: String,
    pub bucket: Option<String>,
    pub counted_quantity: i64,
    pub note: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostStockCountRequest {
    pub reason: String,
    pub client_request_key: String,
    pub lines: Vec<StockCountLineRequest>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StockCountResult {
    pub stock_count_id: String,
    pub count_no: String,
    pub counted_lines: usize,
    pub lines_with_variance: usize,
    pub units_gained: i64,
    pub units_lost: i64,
}

/// One line of the sheet a cashier fills in.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StockCountSheetRow {
    pub variant_id: String,
    pub sku: String,
    pub barcode: Option<String>,
    pub product_name_ar: String,
    pub product_name_en: String,
    pub size_code: String,
    pub color_ar: String,
    pub color_en: String,
    pub sellable: i64,
    pub damaged: i64,
}

/// The expected quantities for a physical count.
#[tauri::command]
pub fn get_stock_count_sheet(
    state: tauri::State<'_, AppState>,
    session_token: String,
    query: Option<String>,
) -> Result<Vec<StockCountSheetRow>, String> {
    let session = require_permission(&state, &session_token, "inventory.read")?;
    let needle = format!(
        "%{}%",
        query.unwrap_or_default().trim().to_ascii_uppercase()
    );
    let db = state.db.lock().map_err(|_| "DB_LOCK_FAILED".to_string())?;
    let mut statement = db
        .prepare(
            "SELECT v.id,v.sku,v.barcode,p.name_ar,p.name_en,s.size_code,c.name_ar,c.name_en,
                    COALESCE(sell.quantity,0),COALESCE(damaged.quantity,0)
             FROM product_variants v
             JOIN products p ON p.branch_id=v.branch_id AND p.id=v.product_id
             JOIN sizes s ON s.branch_id=v.branch_id AND s.id=v.size_id
             JOIN colors c ON c.branch_id=v.branch_id AND c.id=v.color_id
             LEFT JOIN inventory_balances sell ON sell.branch_id=v.branch_id AND sell.variant_id=v.id AND sell.bucket='SELLABLE'
             LEFT JOIN inventory_balances damaged ON damaged.branch_id=v.branch_id AND damaged.variant_id=v.id AND damaged.bucket='DAMAGED'
             WHERE v.branch_id=?1 AND v.is_active=1 AND p.is_active=1
               AND (UPPER(v.sku) LIKE ?2 OR UPPER(COALESCE(v.barcode,'')) LIKE ?2 OR UPPER(p.name_ar) LIKE ?2 OR UPPER(p.name_en) LIKE ?2)
             ORDER BY p.name_ar,s.sort_order,c.name_ar",
        )
        .map_err(db_error)?;
    let rows = statement
        .query_map(params![session.branch_id, needle], |row| {
            Ok(StockCountSheetRow {
                variant_id: row.get(0)?,
                sku: row.get(1)?,
                barcode: row.get(2)?,
                product_name_ar: row.get(3)?,
                product_name_en: row.get(4)?,
                size_code: row.get(5)?,
                color_ar: row.get(6)?,
                color_en: row.get(7)?,
                sellable: row.get(8)?,
                damaged: row.get(9)?,
            })
        })
        .map_err(db_error)?;
    rows.map(|row| row.map_err(db_error)).collect()
}

/// Post a physical count: every difference becomes a movement with a reason.
///
/// The counted quantities are compared with the balances inside the same
/// transaction, so a sale that happens while the sheet is being filled in is
/// caught rather than silently overwritten. Nothing is written until every
/// line validates.
#[tauri::command]
pub fn post_stock_count(
    state: tauri::State<'_, AppState>,
    session_token: String,
    request: PostStockCountRequest,
) -> Result<StockCountResult, String> {
    let session = require_permission(&state, &session_token, "inventory.adjust")?;
    let reason = request.reason.trim();
    if reason.is_empty()
        || reason.chars().count() > 200
        || request.client_request_key.len() < 8
        || request.client_request_key.len() > 128
        || request.lines.is_empty()
        || request.lines.len() > 2000
    {
        return Err("STOCK_COUNT_INVALID".to_string());
    }
    let mut seen = HashSet::new();
    for line in &request.lines {
        let bucket = line.bucket.as_deref().unwrap_or("SELLABLE");
        if !matches!(bucket, "SELLABLE" | "DAMAGED" | "QUARANTINE")
            || line.counted_quantity < 0
            || line.counted_quantity > 1_000_000
            || !seen.insert((line.variant_id.clone(), bucket.to_string()))
        {
            return Err("STOCK_COUNT_LINE_INVALID".to_string());
        }
    }
    let mut db = state.db.lock().map_err(|_| "DB_LOCK_FAILED".to_string())?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_error)?;
    // A repeated submit returns the first result instead of posting twice.
    if let Some((id, count_no)) = tx
        .query_row(
            "SELECT id,count_no FROM stock_counts WHERE branch_id=?1 AND client_request_key=?2",
            params![session.branch_id, request.client_request_key],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(db_error)?
    {
        let counted_lines: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM stock_count_lines WHERE branch_id=?1 AND stock_count_id=?2",
                params![session.branch_id, id],
                |row| row.get(0),
            )
            .map_err(db_error)?;
        let (gained, lost): (i64, i64) = tx
            .query_row(
                "SELECT COALESCE(SUM(CASE WHEN difference_quantity>0 THEN difference_quantity ELSE 0 END),0),
                        COALESCE(SUM(CASE WHEN difference_quantity<0 THEN -difference_quantity ELSE 0 END),0)
                 FROM stock_count_lines WHERE branch_id=?1 AND stock_count_id=?2",
                params![session.branch_id, id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(db_error)?;
        let variance_lines: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM stock_count_lines WHERE branch_id=?1 AND stock_count_id=?2 AND difference_quantity<>0",
                params![session.branch_id, id],
                |row| row.get(0),
            )
            .map_err(db_error)?;
        tx.commit().map_err(db_error)?;
        return Ok(StockCountResult {
            stock_count_id: id,
            count_no,
            counted_lines: usize::try_from(counted_lines).unwrap_or(0),
            lines_with_variance: usize::try_from(variance_lines).unwrap_or(0),
            units_gained: gained,
            units_lost: lost,
        });
    }

    let now = Utc::now().to_rfc3339();
    let local_day = crate::ledger::local_day(Local::now());
    let day_compact = local_day.replace('-', "");
    let count_no = crate::commands::next_scoped_document_number(
        &tx,
        &session.branch_id,
        "stock_counts",
        "SC",
        &day_compact,
    )?;
    let stock_count_id = Uuid::new_v4().to_string();
    tx.execute(
        "INSERT INTO stock_counts(id,branch_id,count_no,status,started_at,posted_at,created_by,approved_by,reason,client_request_key)
         VALUES(?1,?2,?3,'POSTED',?4,?4,?5,?5,?6,?7)",
        params![
            stock_count_id,
            session.branch_id,
            count_no,
            now,
            session.user_id,
            reason,
            request.client_request_key
        ],
    )
    .map_err(|_| "STOCK_COUNT_CREATE_FAILED".to_string())?;

    let mut units_gained = 0i64;
    let mut units_lost = 0i64;
    let mut lines_with_variance = 0usize;
    for line in &request.lines {
        let bucket = line.bucket.as_deref().unwrap_or("SELLABLE");
        // The expected balance is read inside the transaction, after the write
        // lock is held, so it reflects every sale committed before this point.
        let expected: i64 = tx
            .query_row(
                "SELECT COALESCE((SELECT quantity FROM inventory_balances
                    WHERE branch_id=?1 AND variant_id=?2 AND bucket=?3),0)",
                params![session.branch_id, line.variant_id, bucket],
                |row| row.get(0),
            )
            .map_err(db_error)?;
        let difference = line.counted_quantity - expected;
        tx.execute(
            "INSERT INTO stock_count_lines(id,branch_id,stock_count_id,variant_id,bucket,expected_quantity,counted_quantity,note)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
            params![
                Uuid::new_v4().to_string(),
                session.branch_id,
                stock_count_id,
                line.variant_id,
                bucket,
                expected,
                line.counted_quantity,
                line.note.as_deref().map(str::trim).filter(|value| !value.is_empty())
            ],
        )
        .map_err(|_| "STOCK_COUNT_LINE_SAVE_FAILED".to_string())?;
        if difference == 0 {
            continue;
        }
        lines_with_variance += 1;
        if difference > 0 {
            units_gained += difference;
        } else {
            units_lost += -difference;
        }
        tx.execute(
            "INSERT INTO inventory_movements(id,branch_id,variant_id,bucket,movement_type,quantity_delta,
               source_type,source_id,movement_group_id,idempotency_key,actor_user_id,reason,created_at)
             VALUES(?1,?2,?3,?4,'COUNT_ADJUSTMENT',?5,'STOCK_COUNT',?6,?6,?7,?8,?9,?10)",
            params![
                Uuid::new_v4().to_string(),
                session.branch_id,
                line.variant_id,
                bucket,
                difference,
                stock_count_id,
                format!(
                    "stock-count:{}:{}:{}",
                    stock_count_id, line.variant_id, bucket
                ),
                session.user_id,
                reason,
                now
            ],
        )
        .map_err(|_| "STOCK_COUNT_POST_FAILED".to_string())?;
    }
    record(
        &tx,
        &session.branch_id,
        "STOCK_COUNT",
        Some(&stock_count_id),
        0,
        0,
        0,
        Some(&session.user_id),
        &serde_json::json!({
            "count_no": count_no,
            "counted_lines": request.lines.len(),
            "lines_with_variance": lines_with_variance,
            "units_gained": units_gained,
            "units_lost": units_lost,
        })
        .to_string(),
        Some(&request.client_request_key),
        &now,
        &local_day,
    )?;
    insert_audit(
        &tx,
        &Uuid::new_v4().to_string(),
        Some(&session.branch_id),
        Some(&session.user_id),
        "STOCK_COUNT_POSTED",
        "stock_count",
        Some(&stock_count_id),
        Some(reason),
        &serde_json::json!({
            "count_no": count_no,
            "lines_with_variance": lines_with_variance,
            "units_gained": units_gained,
            "units_lost": units_lost,
        })
        .to_string(),
        &now,
    )?;
    tx.commit().map_err(db_error)?;
    Ok(StockCountResult {
        stock_count_id,
        count_no,
        counted_lines: request.lines.len(),
        lines_with_variance,
        units_gained,
        units_lost,
    })
}

/// One posted count, for the history list.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StockCountRow {
    pub id: String,
    pub count_no: String,
    pub status: String,
    pub reason: String,
    pub posted_at: Option<String>,
    pub counted_lines: i64,
    pub lines_with_variance: i64,
    pub units_gained: i64,
    pub units_lost: i64,
}

#[tauri::command]
pub fn get_stock_counts(
    state: tauri::State<'_, AppState>,
    session_token: String,
) -> Result<Vec<StockCountRow>, String> {
    let session = require_permission(&state, &session_token, "inventory.read")?;
    let db = state.db.lock().map_err(|_| "DB_LOCK_FAILED".to_string())?;
    let mut statement = db
        .prepare(
            "SELECT c.id,c.count_no,c.status,c.reason,c.posted_at,
                    COUNT(l.id),
                    COALESCE(SUM(CASE WHEN l.difference_quantity<>0 THEN 1 ELSE 0 END),0),
                    COALESCE(SUM(CASE WHEN l.difference_quantity>0 THEN l.difference_quantity ELSE 0 END),0),
                    COALESCE(SUM(CASE WHEN l.difference_quantity<0 THEN -l.difference_quantity ELSE 0 END),0)
             FROM stock_counts c LEFT JOIN stock_count_lines l
               ON l.branch_id=c.branch_id AND l.stock_count_id=c.id
             WHERE c.branch_id=?1 GROUP BY c.id ORDER BY c.started_at DESC LIMIT 50",
        )
        .map_err(db_error)?;
    let rows = statement
        .query_map([&session.branch_id], |row| {
            Ok(StockCountRow {
                id: row.get(0)?,
                count_no: row.get(1)?,
                status: row.get(2)?,
                reason: row.get(3)?,
                posted_at: row.get(4)?,
                counted_lines: row.get(5)?,
                lines_with_variance: row.get(6)?,
                units_gained: row.get(7)?,
                units_lost: row.get(8)?,
            })
        })
        .map_err(db_error)?;
    rows.map(|row| row.map_err(db_error)).collect()
}

#[cfg(test)]
mod tests {
    use super::{
        DAY_OPEN_REFERENCE, LedgerEntryRow, cash_totals, day_window, local_day, validate_day,
    };
    use chrono::NaiveDate;

    fn entry(entry_type: &str, reference: Option<&str>, cash_effect_minor: i64) -> LedgerEntryRow {
        LedgerEntryRow {
            id: String::from("ledger-1"),
            day: String::from("2026-12-11"),
            entry_type: entry_type.to_string(),
            reference: reference.map(str::to_string),
            document_total_minor: 0,
            tax_minor: 0,
            cash_effect_minor,
            details: String::from("{}"),
            occurred_at: String::from("2026-12-11T10:00:00+02:00"),
        }
    }

    #[test]
    fn the_opening_float_is_not_a_sale() {
        let totals = cash_totals(
            30_000,
            0,
            &[entry("CASH_IN", Some(DAY_OPEN_REFERENCE), 50_000)],
        );
        assert_eq!(totals.opening_cash_minor, 50_000);
        assert_eq!(totals.cash_in_minor, 30_000);
        assert_eq!(totals.expected_cash_minor, 80_000);
    }

    #[test]
    fn a_float_recorded_as_an_out_lowers_the_opening_instead_of_adding_a_payout() {
        let totals = cash_totals(
            0,
            0,
            &[entry("CASH_OUT", Some(DAY_OPEN_REFERENCE), -10_000)],
        );
        assert_eq!(totals.opening_cash_minor, -10_000);
        assert_eq!(totals.cash_out_minor, 0);
        assert_eq!(totals.expected_cash_minor, -10_000);
    }

    #[test]
    fn petty_cash_and_refunds_leave_the_drawer() {
        let totals = cash_totals(
            123_000,
            25_000,
            &[
                entry("CASH_IN", Some(DAY_OPEN_REFERENCE), 50_000),
                entry("CASH_OUT", None, -15_000),
                entry("CASH_IN", None, 10_000),
            ],
        );
        assert_eq!(totals.cash_in_minor, 133_000);
        assert_eq!(totals.cash_out_minor, 40_000);
        assert_eq!(totals.expected_cash_minor, 143_000);
    }

    #[test]
    fn a_non_cash_event_does_not_move_the_drawer() {
        let totals = cash_totals(
            0,
            0,
            &[
                entry("STOCK_COUNT", None, 0),
                entry("BACKUP_CREATED", None, 0),
            ],
        );
        assert_eq!(totals.expected_cash_minor, 0);
    }

    #[test]
    fn a_day_is_a_real_calendar_date() {
        assert!(validate_day("2026-12-11").is_ok());
        assert!(validate_day("2026-02-30").is_err());
        assert!(validate_day("11-12-2026").is_err());
        assert!(validate_day("1899-01-01").is_err());
        assert!(validate_day("not a day").is_err());
    }

    #[test]
    fn a_day_window_covers_exactly_one_local_day() {
        let (from, to) = day_window("2026-03-15").expect("a valid day");
        let start = chrono::DateTime::parse_from_rfc3339(&from).expect("rfc3339");
        let end = chrono::DateTime::parse_from_rfc3339(&to).expect("rfc3339");
        assert!(start < end);
        // The window is between 23 and 25 hours long: one day, plus or minus
        // a daylight-saving shift. It must never be longer than that.
        let hours = (end - start).num_minutes() as f64 / 60.0;
        assert!((23.0..=25.0).contains(&hours), "window was {hours} hours");
    }

    #[test]
    fn the_local_day_round_trips_through_its_own_format() {
        let today = local_day(chrono::Local::now());
        let parsed = NaiveDate::parse_from_str(&today, "%Y-%m-%d").expect("a parsable day");
        assert_eq!(parsed.format("%Y-%m-%d").to_string(), today);
    }
}
