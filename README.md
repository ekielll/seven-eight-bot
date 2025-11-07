# Seven Eight Studios — Messenger AI Bot

A minimal Node/Express bot that implements:
- Warm Taglish replies, carousel with up to 10 cards, service-specific order forms
- Lead scoring + admin notifications
- Human handoff for ₱4,999 Seven Eight Package
- Welcome triage and Click-to-Message compatibility

## 1) Install
```bash
npm install
cp .env.example .env
# Fill .env with your tokens/links
```

## 2) Setup on Meta App (Quick)
1. App Dashboard → **Messenger** → **Settings** → Access Tokens → Choose your Page → **Generate Page Access Token** → put in `.env` as `FB_PAGE_TOKEN`.
2. Deploy this server (Render/Vercel/your VPS) and get `PUBLIC_URL` (must be https).
3. In App Dashboard → Messenger → **Webhooks** → **Add Callback URL**: `PUBLIC_URL/webhook`, and set **Verify Token** = `FB_VERIFY_TOKEN` from `.env`.
4. **Subscribe** the app to the Page events: check **messages** and **messaging_postbacks**.
5. DM your Page `"/whoami"` and note your PSID; set `ADMIN_PSID` in `.env`.
6. Send “hi” to your Page to see welcome triage. Use quick replies and order forms.

## 3) Test Checklist
- GET /webhook verification returns the challenge (configured via Verify Token).
- Packages intro + carousel appears for **SEE_PACKAGES**.
- **ORDER_<serviceId>** starts name → phone → up to 3 service questions → summary + score + CTA.
- **seven_eight_package** triggers immediate **HUMAN** handoff.
- Admin receives lead summaries and handoff messages.
- Payment link auto-sends for lead score ≥70 if `PAYMENT_LINK` or `close.payment_link` is set.

## 4) Notes
- To change services/questions/policies, edit `biz.json`.
- For top hero images after carousel, use `BIZ.top_images` in your flow if desired.
- For OpenAI fallback Q&A, integrate completions with `SYSTEM_PROMPT` (left out for MVP stability).
- Never request OTP or card details in chat; use official links only.

## 5) Run locally
```bash
npm run start
# Use an HTTPS tunnel like ngrok to expose PUBLIC_URL, then set webhook
```

---
© Seven Eight Studios
