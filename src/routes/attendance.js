/**
 * Attendance routes
 *
 * GET  /api/attendance                        — fetch attendance for a date (join SmartOffice + DB)
 * POST /api/attendance/sync                   — force-refresh from SmartOffice
 * POST /api/attendance/leave                  — mark a student On Leave
 * PUT  /api/attendance/record                 — manually override punch/status
 * POST /api/attendance/notify-whatsapp        — send WhatsApp alerts for absent students
 */

const express = require("express");
const { query } = require("../config/db");
const {
  fetchBiometricLogs,
  buildAttendanceRecords,
  computeSummary,
} = require("../services/smartoffice");

const router = express.Router();

// ─── Shared: build full attendance response for a date ────────────────────────
async function getAttendanceForDate(date) {
  // 1. Load all students from DB
  const students = await query(
    "SELECT * FROM students ORDER BY name ASC"
  );

  // 2. Fetch raw biometric logs from SmartOffice
  let logs = [];
  let smartOfficeError = null;
  try {
    logs = await fetchBiometricLogs(date, date);
  } catch (err) {
    smartOfficeError = err.message;
    console.warn(`[Attendance] SmartOffice error (proceeding with DB data): ${err.message}`);
  }

  // 3. Load leave set for this date
  const leaveRows = await query(
    "SELECT student_code FROM leaves WHERE date = ?",
    [date]
  );
  const leaveSet = new Set(leaveRows.map((r) => String(r.student_code).trim()));

  // 4. Load override map for this date
  const overrideRows = await query(
    "SELECT * FROM attendance_overrides WHERE date = ?",
    [date]
  );
  const overrideMap = new Map(
    overrideRows.map((r) => [String(r.student_code).trim(), r])
  );

  // 5. Build enriched records
  const records = buildAttendanceRecords(students, logs, date, leaveSet, overrideMap);
  const summary = computeSummary(records);

  return {
    success:          true,
    records,
    summary,
    syncedAt:         new Date().toISOString(),
    smartOfficeError: smartOfficeError || undefined,
  };
}

// ── GET /api/attendance?date=YYYY-MM-DD ───────────────────────────────────────
router.get("/", async (req, res) => {
  const { date } = req.query;

  if (!date) {
    return res.status(400).json({
      success: false,
      error: "date query param is required (YYYY-MM-DD)",
    });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({
      success: false,
      error: "Invalid date format. Use YYYY-MM-DD",
    });
  }

  try {
    const result = await getAttendanceForDate(date);
    return res.json(result);
  } catch (err) {
    console.error("[Attendance] GET /", err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ── POST /api/attendance/sync ─────────────────────────────────────────────────
router.post("/sync", async (req, res) => {
  const { date } = req.body;

  if (!date) {
    return res.status(400).json({
      success: false,
      error: "date is required in the request body",
    });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({
      success: false,
      error: "Invalid date format. Use YYYY-MM-DD",
    });
  }

  try {
    const result = await getAttendanceForDate(date);
    return res.json(result);
  } catch (err) {
    console.error("[Attendance] POST /sync", err.message);
    return res.status(502).json({ success: false, error: err.message });
  }
});

// ── POST /api/attendance/leave ────────────────────────────────────────────────
router.post("/leave", async (req, res) => {
  const { studentCode, date } = req.body;

  if (!studentCode || !date) {
    return res.status(400).json({
      success: false,
      error: "studentCode and date are required",
    });
  }

  try {
    // Ensure student exists
    const students = await query(
      "SELECT id FROM students WHERE code = ?",
      [studentCode]
    );
    if (!students.length) {
      return res.status(404).json({
        success: false,
        error: `Student with code "${studentCode}" not found`,
      });
    }

    // Upsert leave record
    await query(
      `INSERT INTO leaves (student_code, date)
       VALUES (?, ?)
       ON DUPLICATE KEY UPDATE created_at = created_at`,
      [studentCode, date]
    );

    return res.json({
      success: true,
      message: `Leave marked for student ${studentCode} on ${date}`,
    });
  } catch (err) {
    console.error("[Attendance] POST /leave", err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ── PUT /api/attendance/record ────────────────────────────────────────────────
router.put("/record", async (req, res) => {
  const { studentCode, date, status, punchIn, punchOut } = req.body;

  if (!studentCode || !date) {
    return res.status(400).json({
      success: false,
      error: "studentCode and date are required",
    });
  }

  const validStatuses = ["Present", "Absent", "Late", "On Leave"];
  if (status && !validStatuses.includes(status)) {
    return res.status(400).json({
      success: false,
      error: `status must be one of: ${validStatuses.join(", ")}`,
    });
  }

  try {
    // Upsert override
    await query(
      `INSERT INTO attendance_overrides (student_code, date, status, punch_in, punch_out, manually_edited)
       VALUES (?, ?, ?, ?, ?, 1)
       ON DUPLICATE KEY UPDATE
         status          = COALESCE(VALUES(status),    status),
         punch_in        = COALESCE(VALUES(punch_in),  punch_in),
         punch_out       = COALESCE(VALUES(punch_out), punch_out),
         manually_edited = 1`,
      [studentCode, date, status || null, punchIn || null, punchOut || null]
    );

    return res.json({
      success: true,
      message: `Attendance record updated for ${studentCode} on ${date}`,
    });
  } catch (err) {
    console.error("[Attendance] PUT /record", err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ── POST /api/attendance/notify-whatsapp ──────────────────────────────────────
/**
 * Sends WhatsApp notifications to parents of absent (and optionally late) students
 * using the Rhaitech WABA API (https://api.rhaitech.online/api/create-message).
 *
 * Body:  { date: "YYYY-MM-DD", includeLate?: boolean }
 *
 * Template variables sent:
 *   {variableKey1} = student name
 *   {variableKey2} = status  ("Absent" | "Late")
 *   {variableKey3} = formatted date/time
 */
router.post("/notify-whatsapp", async (req, res) => {
  const axios    = require("axios");
  const FormData = require("form-data");

  const { date, includeLate = false } = req.body;

  if (!date) {
    return res.status(400).json({ success: false, error: "date is required" });
  }

  // ── WABA credentials (always prefer env vars) ──────────────────────────────
  const WABA_API_URL  = process.env.WHATSAPP_API_URL   || "https://api.rhaitech.online/api/create-message";
  const WABA_APP_KEY  = process.env.WHATSAPP_APP_KEY   || process.env.WABA_APPKEY  || "5a045d2e-78ca-4b46-80d7-aa12fa7d879d";
  const WABA_AUTH_KEY = process.env.WHATSAPP_AUTH_KEY  || process.env.WABA_AUTHKEY || "EuGvoYSMbgDmtYCdcHIc9XGnQsghf9oUkqhaJ9tQQ5fQAf64vi";
  const TEMPLATE_ID   = process.env.WHATSAPP_TEMPLATE_ID || "Present";
  const LANGUAGE      = process.env.WHATSAPP_LANGUAGE    || "en";

  try {
    const result = await getAttendanceForDate(date);

    // Collect students to notify (absent always; late only when includeLate=true)
    const toNotify = result.records.filter((r) => {
      if (r.status === "Absent") return true;
      if (includeLate && r.status === "Late") return true;
      return false;
    });

    if (toNotify.length === 0) {
      return res.json({
        success: true,
        message: `No absent${includeLate ? "/late" : ""} students found for ${date}.`,
        date,
        summary: { absent: 0, late: 0, queued: 0 },
      });
    }

    // ── Respond immediately so Nginx doesn't time out ──────────────────────
    res.json({
      success: true,
      message: `WhatsApp notifications started in background for ${toNotify.length} student(s).`,
      date,
      summary: {
        absent:  result.records.filter((r) => r.status === "Absent").length,
        late:    result.records.filter((r) => r.status === "Late").length,
        queued:  toNotify.length,
      },
    });

    // ── Background sending loop ────────────────────────────────────────────
    (async () => {
      let sent = 0, failed = 0, skipped = 0;

      for (const record of toNotify) {
        try {
          const student = record.student;

          // Prefer parentMobile; fall back to student's own contact number
          const rawMobile = student.parentMobile || student.contact;
          if (!rawMobile) {
            skipped++;
            console.warn(`[WhatsApp] ⚠️ Skipped ${student.name} — no mobile number`);
            continue;
          }

          // Normalise → 91XXXXXXXXXX
          let mobile = String(rawMobile).replace(/\D/g, "");
          if (!mobile.startsWith("91")) mobile = "91" + mobile;

          // Human-readable date for the template
          const formattedDate = new Date(date).toLocaleString("en-IN", {
            day:    "2-digit",
            month:  "2-digit",
            year:   "numeric",
            hour:   "2-digit",
            minute: "2-digit",
            hour12: true,
          });

          const form = new FormData();
          form.append("appkey",      WABA_APP_KEY);
          form.append("authkey",     WABA_AUTH_KEY);
          form.append("to",          mobile);
          form.append("template_id", TEMPLATE_ID);
          form.append("language",    LANGUAGE);

          // ── Template variables — adjust keys to match your WABA template ──
          form.append("variables[{variableKey1}]", student.name);
          form.append("variables[{variableKey2}]", record.status);  // "Absent" or "Late"
          form.append("variables[{variableKey3}]", formattedDate);

          const response = await axios.post(WABA_API_URL, form, {
            headers: form.getHeaders(),
            timeout: 30000,
          });

          sent++;
          console.log(
            `[WhatsApp] ✅ Sent to ${student.name} (${mobile}) — ${record.status}`,
            response.data
          );
        } catch (err) {
          failed++;
          const errMsg = err.response?.data?.message || err.response?.data || err.message;
          console.error(
            `[WhatsApp] ❌ Failed for ${record.student?.name || "Unknown"}:`,
            errMsg
          );
        }

        // 1.5 s delay between messages to respect Rhaitech rate limits
        await new Promise((r) => setTimeout(r, 1500));
      }

      console.log(
        `[WhatsApp] Batch done — Sent: ${sent}, Failed: ${failed}, Skipped: ${skipped}`
      );
    })().catch((err) => console.error("[WhatsApp] Background loop error:", err));

  } catch (err) {
    console.error("[WhatsApp] POST /notify-whatsapp", err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
