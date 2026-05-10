# qb-engineer-voice

Self-hosted outbound-calling service for QB Engineer's high-volume lead-marketing workflows.
Lives in a separate repo so the main app stays free of telephony operational surface (SIP
servers, RTP/SRTP, codec negotiation, voicemail routing) while still getting power-dialer /
voicemail-drop / call-recording when an install opts in.

## What this is

A small Node.js service that wraps [Asterisk](https://www.asterisk.org) via its
[ARI (Asterisk REST Interface)](https://wiki.asterisk.org/wiki/display/AST/Asterisk+REST+Interface)
and exposes the `IOutboundCallService` contract the main UI consumes.

```
qb-engineer-ui  →  /api/voice/call  →  qb-engineer-voice  →  ARI  →  Asterisk  →  SIP trunk  →  PSTN
```

The whole point of this repo: the **call control** is open-source + self-hosted (Asterisk has been
the standard for 25 years); the **SIP trunk** is a commodity layer where you pay only for the
minutes you use, and switching providers is a credentials change, not a rewrite.

## What you bring

A SIP trunk account from any provider:
- [VoIP.ms](https://voip.ms) — pay-as-you-go, ~$0.01/min outbound US
- [Telnyx](https://telnyx.com) — ~$0.005/min outbound US
- [Bandwidth](https://www.bandwidth.com) — enterprise volumes
- [Flowroute](https://www.flowroute.com), [Plivo](https://www.plivo.com), etc.

All speak plain SIP. The `asterisk/pjsip.conf` template assumes a username/password registration;
adapt as needed for IP-auth trunks.

## What you don't bring

Nothing. No Twilio account, no carrier licensing, no kernel-mode SIP stack. Asterisk handles all
of that inside the Docker container.

## Capabilities

| Feature | Status |
|---|---|
| Outbound call placement | ✓ Asterisk Originate via ARI |
| Call-status webhook to main app | ✓ POSTs to `qb-engineer-api/api/v1/voice/webhook` |
| Voicemail drop (pre-recorded) | ⏳ TODO — drop file into `/var/spool/asterisk/voicemail` and use ARI Channel#play |
| Call recording | ⏳ TODO — `MixMonitor` action; user enables per-install per legal / consent posture |
| Power-dialer (auto-advance) | ⏳ TODO — main app's worker queue pushes next-up via SignalR |
| Inbound calls | ⏳ Not in scope — main app's existing `CAP-EXT-VOIP-SYNC` (Twilio) handles inbound today |

## Quickstart

```bash
git clone https://github.com/danielhokanson/qb-engineer-voice.git
cd qb-engineer-voice
cp .env.example .env       # fill in SIP trunk credentials
docker compose up -d
```

Then on the main app side, switch the `IOutboundCallService` binding from `TelLinkOutboundService`
to `AsteriskOutboundService` (registered alongside; not active by default) and point
`VOICE_SERVICE_URL` at this container's `http://qb-engineer-voice:3030`.

## Why not Twilio?

Twilio's Programmable Voice API is great, but it's a proprietary API — every call you make ties
you to their billing + API stability + business decisions. Their **SIP Trunking** product is
fine and would work with this repo; their **Programmable Voice** product is the lock-in trap.

For shops that want cloud-managed call control with zero ops, the main app's
`TwilioOutboundService` (registered alongside `TelLinkOutboundService` and `AsteriskOutboundService`)
is the right pick. This repo exists for shops that want full self-hosted call control without
that lock-in.

## License

MIT.
