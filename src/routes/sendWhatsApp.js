const axios    = require("axios");
const FormData = require("form-data");

const WHATSAPP_API_URL = process.env.WHATSAPP_API_URL  || "https://api.rhaitech.online/api/create-message";
const APP_KEY          = process.env.WHATSAPP_APP_KEY  || process.env.WABA_APPKEY  || "5a045d2e-78ca-4b46-80d7-aa12fa7d879d";
const AUTH_KEY         = process.env.WHATSAPP_AUTH_KEY || process.env.WABA_AUTHKEY || "EuGvoYSMbgDmtYCdcHIc9XGnQsghf9oUkqhaJ9tQQ5fQAf64vi";
const TEMPLATE_ID      = process.env.WHATSAPP_TEMPLATE_ID || "Present";
const LANGUAGE         = process.env.WHATSAPP_LANGUAGE    || "en";

/**
 * Send a WhatsApp notification for a single biometric punch event.
 * Uses the Rhaitech WABA API: https://api.rhaitech.online/api/create-message
 *
 * Template variables:
 *   {variableKey1} = student name
 *   {variableKey2} = status  (e.g. "Present" / "Exited")
 *   {variableKey3} = timestamp
 *
 * @param {Object} log  A single SmartOffice log entry
 */
async function sendWhatsApp(log) {
  try {
    const studentName = log.EmployeeName || "Student";
    const status      = log.InOutMode === 0 ? "Present" : "Exited";
    const time        = new Date(log.LogDate || log.DateTime).toLocaleString("en-IN");

    const mobile = log.Mobile || log.ContactNumber;
    if (!mobile || mobile === "91XXXXXXXXXX") {
      console.log(`[WhatsApp] Skipped ${studentName} — no valid mobile number`);
      return;
    }

    // Normalise mobile → 91XXXXXXXXXX
    let cleanMobile = String(mobile).replace(/\D/g, "");
    if (!cleanMobile.startsWith("91")) {
      cleanMobile = "91" + cleanMobile;
    }

    const form = new FormData();
    form.append("appkey",  APP_KEY);
    form.append("authkey", AUTH_KEY);
    form.append("to",      cleanMobile);
    form.append("template_id", TEMPLATE_ID);
    form.append("language",    LANGUAGE);

    // Template variables
    form.append("variables[{variableKey1}]", studentName);
    form.append("variables[{variableKey2}]", status);
    form.append("variables[{variableKey3}]", time);

    const response = await axios.post(WHATSAPP_API_URL, form, {
      headers: form.getHeaders(),
      timeout: 30000,
    });

    console.log(`[WhatsApp] ✅ Sent to ${studentName} (${cleanMobile})`);
    return response.data;
  } catch (err) {
    const errorMsg = err.response?.data?.message || err.response?.data || err.message;

    if (typeof errorMsg === "string" && errorMsg.includes("Too Many Attempts")) {
      console.warn(`[WhatsApp] ⚠️ Rate-limited for ${log.EmployeeName || "Unknown"} — will retry later`);
    } else {
      console.error(`[WhatsApp] ❌ Failed for ${log.EmployeeName || "Unknown"}:`, errorMsg);
    }
  }
}

module.exports = sendWhatsApp;
