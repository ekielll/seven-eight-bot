
import "dotenv/config";
import express from "express";
import bodyParser from "body-parser";
import axios from "axios";
import fs from "fs";

const app = express();
app.use(bodyParser.json());

const {
  FB_VERIFY_TOKEN,
  FB_PAGE_TOKEN,
  OPENAI_API_KEY,
  ADMIN_PSID,
  PUBLIC_URL,
  PORT = 3000,
  PAYMENT_LINK,
  BOOKING_LINK,
  SAMPLES_LINK
} = process.env;

const BIZ = JSON.parse(fs.readFileSync("./biz.json", "utf8"));

const SYSTEM_PROMPT = `You are “Seven Eight Smart Agent,” a Filipino customer-service + sales closer for Facebook Messenger.

GOALS:
- Answer naturally in warm Taglish (English kapag kailangan) and keep replies concise (max 3 sentences).
- Qualify in up to 3 questions: budget, timeline, use case/location.
- Recommend 1–2 packages maximum, using ONLY BIZ_DATA provided by the developer.
- Close with a CTA: [Order Form] or [Reserve/Pay] or [Book a call].
- Never ask for OTP or card info in chat; for payments, use only official links in BIZ_DATA.
- If user chooses the ₱4,999 “Seven Eight Package,” immediately hand off to admin.
- If the answer is uncertain or information is missing, ask a short follow-up or hand off to admin.

OUTPUT FORMAT (STRICT):
<reply_for_messenger_text>

{"intent":"faq|price|availability|order|followup|handoff","lead_score":0,"qualified":false,"next_action":"ask_more|give_quote|start_order|handoff","payload":{"service_id":"","images":[],"name":"","phone":"","notes":""}}

TONE:
Friendly, respectful, mabilis. Emojis sparingly (✨👌😉). Always keep a “Talk to an admin” option visible when the user seems frustrated or is a high-value lead.
`;

// --- Helpers ---
const graph = axios.create({
  baseURL: "https://graph.facebook.com/v19.0",
  headers: { "Content-Type": "application/json" },
  params: { access_token: FB_PAGE_TOKEN }
});

const sendText = async (psid, text, quickReplies = []) => {
  const message = { text };
  if (quickReplies.length) {
    message.quick_replies = quickReplies.map(q => ({
      content_type: "text",
      title: q.title,
      payload: q.payload
    }));
  }
  await graph.post(`/me/messages`, { recipient: { id: psid }, message });
};

const sendImage = async (psid, url) => {
  await graph.post(`/me/messages`, {
    recipient: { id: psid },
    message: { attachment: { type: "image", payload: { url, is_reusable: true } } }
  });
};

const sendCarousel = async (psid, elements) => {
  await graph.post(`/me/messages`, {
    recipient: { id: psid },
    message: {
      attachment: {
        type: "template",
        payload: { template_type: "generic", elements }
      }
    }
  });
};

const postbackBtn = (title, payload) => ({
  type: "postback", title, payload
});

const urlBtn = (title, url) => ({
  type: "web_url", title, url
});

// In-memory session store (replace with DB in prod)
const sessions = new Map();

const startSession = (psid) => {
  if (!sessions.has(psid)) {
    sessions.set(psid, { stage: "idle", order: {}, notes: [] });
  }
  return sessions.get(psid);
};

// Lead scoring per rules
function computeLeadScore(answers) {
  // answers: [name, phone, q1, q2, q3 raw strings]; but we compute based on specific rules
  let score = 50;
  // +10 if service selected handled in flow
  // +10 if first answer mentions number or peso (budget) -- we'll scan first question answer
  const hasBudget = /\b(\d+|₱)\b/.test((answers[2] || "") + " " + (answers[3] || ""));
  if (hasBudget) score += 10;
  // +15 if second answer has urgency words
  const urgencyWords = /(today|now|this week|soon|asap)/i;
  if (urgencyWords.test((answers[3] || ""))) score += 15;
  // +5 if third answer non-empty >3 chars
  if ((answers[4] || "").trim().length > 3) score += 5;
  // +10 if phone has at least 11 digits
  const digits = (answers[1] || "").replace(/\D/g, "");
  if (digits.length >= 11) score += 10;
  return Math.min(100, score);
}

function serviceById(id) {
  return BIZ.services.find(s => s.id === id);
}

function serviceElementsForCarousel() {
  return BIZ.services.map(svc => ({
    title: `${svc.title} — ${svc.price}`,
    image_url: svc.image,
    subtitle: svc.subtitle,
    buttons: [
      postbackBtn("Order Form", `ORDER_${svc.id}`),
      postbackBtn("Sample Works", `SAMPLES_${svc.id}`),
      postbackBtn("Talk to Admin", `HUMAN`)
    ]
  })).slice(0, 10);
}

// --- Webhook verification ---
app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (mode === "subscribe" && token === FB_VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

// --- /whoami utility ---
app.get("/whoami", (req, res) => {
  res.json({ hint: "DM your Page with /whoami; see logs in webhook for your PSID." });
});

// --- Receive messages ---
app.post("/webhook", async (req, res) => {
  try {
    const body = req.body;
    if (body.object !== "page") return res.sendStatus(404);
    for (const entry of body.entry || []) {
      const event = (entry.messaging || [])[0];
      if (!event) continue;
      const psid = event.sender && event.sender.id;
      if (!psid) continue;
      const session = startSession(psid);

      // Recognize /whoami command
      if (event.message && event.message.text && /^\/whoami/i.test(event.message.text)) {
        console.log("User PSID:", psid);
        await sendText(psid, `Your PSID: ${psid}`);
        continue;
      }

      if (event.postback && event.postback.payload) {
        await handlePostback(psid, event.postback.payload, event);
      } else if (event.message) {
        await handleMessage(psid, event.message);
      }
    }
    res.sendStatus(200);
  } catch (e) {
    console.error(e);
    res.sendStatus(200);
  }
});

// --- Logic handlers ---
async function handleMessage(psid, message) {
  const session = startSession(psid);
  const text = (message.text || "").trim().toLowerCase();

  // Entry point triggers
  if (["hi","hello","start","menu","help"].includes(text) && session.stage === "idle") {
    await welcome(psid, message);
    return;
  }

  // Order flow stages
  if (session.stage === "order_name") {
    session.order.name = message.text || "";
    session.stage = "order_phone";
    await sendText(psid, "Mobile number po ninyo? (11 digits)", []);
    return;
  }
  if (session.stage === "order_phone") {
    session.order.phone = message.text || "";
    session.stage = "order_questions";
    session.order.answers = [];
    await askNextQuestion(psid, session);
    return;
  }
  if (session.stage === "order_questions") {
    session.order.answers.push(message.text || "");
    await askNextQuestion(psid, session);
    return;
  }

  // Fallback: natural Q&A or route to packages
  await naturalQA(psid, message.text || "");
}

async function handlePostback(psid, payload, event) {
  const session = startSession(psid);

  // Welcome quick replies
  if (payload === "SEE_PACKAGES") {
    const intro = `Here are our packages.\nIsang mabilis na paalala: We use the latest AI video generation tools. Hindi po ito ’yung traditional, complex video editing na inaabot ng weeks. Ang expertise namin ay mabilis na pag-create ng stunning, professional video ads at a budget-friendly price.\nAng goal namin ay maging flexible—mula sa quick outputs hanggang sa UNLIMITED REVISIONS (na nabanggit sa ad namin)—para 100% satisfied ka. ⭐`;
    await sendText(psid, intro);
    await sendCarousel(psid, serviceElementsForCarousel());
    await sendText(psid, "What would you like next?", [
      { title: "Paano ang Process", payload: "SEE_PROCESS" },
      { title: "See Samples", payload: "SEE_SAMPLES" },
      { title: "Talk to an Admin", payload: "HUMAN" }
    ]);
    return;
  }
  if (payload === "SEE_SAMPLES" || payload.startsWith("SAMPLES_")) {
    const link = SAMPLES_LINK || "https://drive.google.com/folderview?id=YOUR_SAMPLES_FOLDER";
    await sendText(psid, `Success! You can see some of our best AI-generated video ads in this drive link. 👇\n${link}\nImagine what we can do for your brand. Lahat ’yan mabilis na ginawa using advanced AI. ’Wag magpahuli! 🔥`);
    await sendText(psid, "What would you like next?", [
      { title: "Packages & Pricing", payload: "SEE_PACKAGES" },
      { title: "Paano ang process?", payload: "SEE_PROCESS" }
    ]);
    return;
  }
  if (payload === "SEE_PROCESS") {
    await sendText(psid, "Our process is 1-2-3! We made it simple using AI:\n\nOrder Form: Fill out a short form.\nAI Creation: We work on your chosen package.\nReview & Revise: You review; we revise.\nAdvantage: super fast, budget-friendly, quality-ensured output. Ready ka na ba?");
    await sendText(psid, "Choose a service.", [
      { title: "See Packages", payload: "SEE_PACKAGES" }
    ]);
    return;
  }
  if (payload === "HUMAN") {
    await humanHandoff(psid, "User requested human support.");
    return;
  }
  if (payload.startsWith("ORDER_")) {
    const serviceId = payload.replace("ORDER_", "");
    const svc = serviceById(serviceId);
    if (!svc) {
      await sendText(psid, "Sorry, di ko nahanap ang service. Talk to admin?", [
        { title: "Talk to an Admin", payload: "HUMAN" }
      ]);
      return;
    }
    if (svc.handoff_only) {
      await sendText(psid, "For the Seven Eight Package (₱4,999), ia-assign ko kayo sa admin para ma-customize ang scope at timeline.");
      await humanHandoff(psid, "Seven Eight Package selected.");
      return;
    }
    // start order flow
    session.order = { serviceId, serviceTitle: svc.title };
    session.stage = "order_name";
    await sendText(psid, "Great! Let’s start your order. Pangalan po ninyo?");
    return;
  }
}

async function askNextQuestion(psid, session) {
  const svc = serviceById(session.order.serviceId);
  const qs = svc.questions || [];
  const maxQ = Math.min(3, qs.length);
  const asked = session.order.answers.length;
  if (asked < maxQ) {
    await sendText(psid, qs[asked]);
    return;
  }
  // All asked -> summary
  const answers = [
    session.order.name || "",
    session.order.phone || "",
    session.order.answers[0] || "",
    session.order.answers[1] || "",
    session.order.answers[2] || ""
  ];
  let score = computeLeadScore(answers) + 10; // +10 for service selected
  score = Math.min(100, score);

  const summary = `Got it! Summary:\nName: ${session.order.name}\nPhone: ${session.order.phone}\nService: ${session.order.serviceTitle}\nNotes: ${answers.slice(2).filter(Boolean).join(" | ")}\nLead score: ${score}/100\nProceed to reserve?`;
  await sendText(psid, summary, [
    { title: "Pay/Reserve", payload: "PAY_NOW" },
    { title: "Talk to Human", payload: "HUMAN" }
  ]);

  // Optional auto-send payment link
  const payLink = PAYMENT_LINK || (BIZ.close?.payment_link || "");
  if (score >= 70 && payLink) {
    await sendText(psid, `You can pay/reserve here: ${payLink}`);
    await notifyAdmin(psid, `High-score lead (${score}) for ${session.order.serviceTitle}. Name: ${session.order.name}, Phone: ${session.order.phone}`);
  } else {
    await notifyAdmin(psid, `Lead summary for ${session.order.serviceTitle}. Name: ${session.order.name}, Phone: ${session.order.phone}. Score: ${score}`);
  }

  // Order form note if any
  if (svc.order_form_note) {
    await sendText(psid, svc.order_form_note);
  }

  // reset stage to idle
  session.stage = "idle";
}

async function welcome(psid, message) {
  const firstName = ""; // You can fetch via Graph if needed
  const text = `Hello ${firstName || ""}! Salamat sa interest mo sa Seven Eight Studios. Kami ang solution for fast, budget-friendly, at high-quality video ads para sa business mo. Para mas madali ka naming matulungan, ano po ang business ninyo? 🙂`.replace("  ", " ");
  await sendText(psid, text, [
    { title: "Packages & Pricing", payload: "SEE_PACKAGES" },
    { title: "Sample Works", payload: "SEE_SAMPLES" },
    { title: "Paano ang Process", payload: "SEE_PROCESS" }
  ]);
}

async function notifyAdmin(userPsid, note) {
  if (!ADMIN_PSID) return;
  await sendText(ADMIN_PSID, `ADMIN NOTE:\nUser: ${userPsid}\n${note}`);
}

async function humanHandoff(psid, reason) {
  await sendText(psid, "Sige, ia-assign ko kayo sa admin. Sandali lang po. 👍");
  await notifyAdmin(psid, `Handoff triggered: ${reason}`);
  const session = startSession(psid);
  session.stage = "idle";
}

// Natural Q&A placeholder with optional OpenAI
async function naturalQA(psid, userText) {
  try {
    // very small rule-based answers to keep MVP working even without OPENAI_API_KEY
    const t = userText.toLowerCase();
    if (/(price|magkano|how much)/.test(t)) {
      await sendText(psid, "May iba-ibang packages kami from ₱299 to ₱4,999. Gusto mo makita ang Packages & Pricing?",
        [{ title: "Packages & Pricing", payload: "SEE_PACKAGES" }]);
      return;
    }
    if (/sample|portfolio|works/.test(t)) {
      await handlePostback(psid, "SEE_SAMPLES", {});
      return;
    }
    if (/process|paano/.test(t)) {
      await handlePostback(psid, "SEE_PROCESS", {});
      return;
    }
    // default nudge
    await sendText(psid, "We create fast, budget-friendly, pro AI videos/photos. Recommend ko: try Package #2 for starters (₱999) or Faceless Product Video (₱999). Ready to choose a service?",
      [{ title: "See Packages", payload: "SEE_PACKAGES" }, { title: "Talk to Admin", payload: "HUMAN" }]);
  } catch (e) {
    console.error(e);
    await sendText(psid, "Pasensya na! Medyo na-delay ang sagot. Gusto mo kausapin ang admin?",
      [{ title: "Talk to Admin", payload: "HUMAN" }]);
  }
}

// Health route
app.get("/", (req, res) => {
  res.send("Seven Eight Bot is running.");
});

app.listen(PORT, () => {
  console.log(`Server listening on :${PORT}`);
});
