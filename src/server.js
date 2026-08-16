/**
 * Phase 1r / Batch 8 — Asterisk ARI bridge.
 *
 * Exposes /api/voice/* endpoints the main forge-ui app calls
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
const ARI_USER = process.env.ARI_USER || 'forge-voice';
const ARI_PASS = process.env.ARI_PASS || 'changeme';
// FORGE_* is the current naming; QB_* is honoured for installs configured
// before the qb-engineer -> forge rebrand.
const WEBHOOK_URL = process.env.FORGE_API_WEBHOOK || process.env.QB_API_WEBHOOK;
const WEBHOOK_SECRET = process.env.FORGE_WEBHOOK_SECRET || process.env.QB_WEBHOOK_SECRET;

const app = express();
app.use(express.json());

let ariClient = null;
const activeCalls = new Map(); // callId → { channel, context, startedAt, direction, from, to }

async function connectAri() {
  ariClient = await ari.connect(ARI_URL, ARI_USER, ARI_PASS);

  ariClient.on('StasisStart', (event, channel) => {
    const callId = channel.id;
    let tracked = activeCalls.get(callId);

    if (!tracked) {
      // Not one of ours, so it is an inbound call arriving on the trunk. This
      // is the case the main app cares about most — a customer ringing in is a
      // communication, and it needs the same record an inbound email gets.
      tracked = {
        channel,
        startedAt: new Date(),
        direction: 'inbound',
        from: channel.caller && channel.caller.number,
        to: channel.dialplan && channel.dialplan.exten,
      };
      activeCalls.set(callId, tracked);
      console.log(`[forge-voice] inbound call ${callId} from ${tracked.from}`);
    }

    // Up is transient — the main app ignores it. Posted so a future
    // screen-pop ("Bob is calling") has an event to listen for.
    postWebhook({
      callId,
      state: 'Up',
      direction: tracked.direction,
      from: tracked.from,
      to: tracked.to,
      context: tracked.context,
    });
  });

  ariClient.on('StasisEnd', (event, channel) => {
    const callId = channel.id;
    const tracked = activeCalls.get(callId);
    if (!tracked) return;

    // The terminal event. This is the one the main app turns into a record, so
    // it carries everything needed to resolve the party and log the duration.
    postWebhook({
      callId,
      state: 'Hangup',
      direction: tracked.direction,
      from: tracked.from,
      to: tracked.to,
      occurredAt: tracked.startedAt.toISOString(),
      durationSeconds: Math.round((Date.now() - tracked.startedAt.getTime()) / 1000),
      context: tracked.context,
    });
    activeCalls.delete(callId);
  });

  ariClient.start('forge-voice');
  console.log('[forge-voice] ARI connected');
}

async function postWebhook(payload) {
  if (!WEBHOOK_URL) return;
  try {
    if (!WEBHOOK_SECRET) {
      // The main app refuses unauthenticated call events, and it is right to:
      // anything that can post here can fabricate a record that the system
      // treats as evidence. Failing loudly beats posting into a 401 loop.
      console.error('[forge-voice] FORGE_WEBHOOK_SECRET is not set; refusing to post call events');
      return;
    }

    const res = await fetch(WEBHOOK_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forge-Voice-Secret': WEBHOOK_SECRET,
      },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      console.error(`[forge-voice] webhook rejected: ${res.status} ${res.statusText}`);
    }
  } catch (err) {
    console.error('[forge-voice] webhook post failed', err.message);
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
      app: 'forge-voice',
      callerId: callerId || 'Forge',
      timeout: 30,
    });
    activeCalls.set(channel.id, {
      channel, context, startedAt: new Date(),
      direction: 'outbound', from: callerId || 'Forge', to: phone,
    });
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
  console.log(`[forge-voice] listening on :${PORT}`);
  connectAri().catch(err => {
    console.error('[forge-voice] ARI connection failed; retrying in 5s', err.message);
    setTimeout(() => connectAri().catch(() => {}), 5000);
  });
});
