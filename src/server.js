/**
 * Phase 1r / Batch 8 — Asterisk ARI bridge.
 *
 * Exposes /api/voice/* endpoints the main qb-engineer-ui app calls
 * through its AsteriskOutboundService impl. Each endpoint translates
 * to one or more ARI calls against the bundled Asterisk instance.
 *
 * Endpoints:
 *   POST /api/voice/call     { phone, callerId?, context?: { entityType, entityId } }
 *       → returns { ok, callId, channel } once Asterisk accepts the Originate.
 *       Call-state changes (Ringing / Up / Busy / NoAnswer / Hangup) post back
 *       to QB_API_WEBHOOK so the main app can auto-log the ContactInteraction.
 *
 *   POST /api/voice/hangup/:callId   → ARI Channel#hangup
 *   GET  /api/voice/status/:callId   → current channel state
 *
 * NOTE: this is the *shape* of the bridge — the actual Originate call needs
 * to be tuned for the deployer's SIP trunk endpoint + caller-id rules.
 * Production deployments fork this and customize the dialplan.
 */
const express = require('express');
const ari = require('ari-client');

const PORT = 3030;
const ARI_URL = process.env.ARI_URL || 'http://localhost:8088';
const ARI_USER = process.env.ARI_USER || 'qb-engineer-voice';
const ARI_PASS = process.env.ARI_PASS || 'changeme';
const WEBHOOK_URL = process.env.QB_API_WEBHOOK;

const app = express();
app.use(express.json());

let ariClient = null;
const activeCalls = new Map(); // callId → { channel, context, startedAt }

async function connectAri() {
  ariClient = await ari.connect(ARI_URL, ARI_USER, ARI_PASS);
  ariClient.on('StasisStart', (event, channel) => {
    const callId = channel.id;
    const tracked = activeCalls.get(callId);
    if (tracked) {
      postWebhook({ callId, state: 'Up', context: tracked.context });
    }
  });
  ariClient.on('StasisEnd', (event, channel) => {
    const callId = channel.id;
    const tracked = activeCalls.get(callId);
    if (tracked) {
      postWebhook({ callId, state: 'Hangup', context: tracked.context });
      activeCalls.delete(callId);
    }
  });
  ariClient.start('qb-engineer-voice');
  console.log('[qb-engineer-voice] ARI connected');
}

async function postWebhook(payload) {
  if (!WEBHOOK_URL) return;
  try {
    await fetch(WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    console.error('[qb-engineer-voice] webhook post failed', err.message);
  }
}

app.post('/api/voice/call', async (req, res) => {
  if (!ariClient) return res.status(503).json({ ok: false, error: 'ari-not-connected' });
  const { phone, callerId, context } = req.body;
  if (!phone) return res.status(400).json({ ok: false, error: 'phone-required' });

  try {
    const channel = ariClient.Channel();
    await channel.originate({
      endpoint: `PJSIP/${phone}@trunk`,
      app: 'qb-engineer-voice',
      callerId: callerId || 'QB Engineer',
      timeout: 30,
    });
    activeCalls.set(channel.id, { channel, context, startedAt: new Date() });
    res.json({ ok: true, callId: channel.id, channel: channel.name });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/voice/hangup/:callId', async (req, res) => {
  const tracked = activeCalls.get(req.params.callId);
  if (!tracked) return res.status(404).json({ ok: false, error: 'unknown-call' });
  try {
    await tracked.channel.hangup();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/voice/status/:callId', (req, res) => {
  const tracked = activeCalls.get(req.params.callId);
  if (!tracked) return res.status(404).json({ ok: false, error: 'unknown-call' });
  res.json({ ok: true, state: tracked.channel.state, startedAt: tracked.startedAt });
});

app.get('/health', (_req, res) => res.json({ ok: true, ariConnected: !!ariClient }));

app.listen(PORT, () => {
  console.log(`[qb-engineer-voice] listening on :${PORT}`);
  connectAri().catch(err => {
    console.error('[qb-engineer-voice] ARI connection failed; retrying in 5s', err.message);
    setTimeout(() => connectAri().catch(() => {}), 5000);
  });
});
