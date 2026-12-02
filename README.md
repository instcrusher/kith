# Kith Talk

Kith Talk is a no-login voice-room app with ephemeral text chat. Each browser keeps its own device profile locally; rooms use invite codes and direct WebRTC audio and reliable data channels. Duplicate profile names receive room-only display labels such as `name`, `name1`, and `name2`; saved usernames are not changed.

## Local development

```bash
npm ci
npm run dev
```

The development server can use the project's embedded PGLite fallback for local signaling. The Vercel deployment must use a shared PostgreSQL service; the PGLite fallback is not the production storage path.

Validate the source before deployment:

```bash
npm run typecheck
npm test
npm run build
```

## Deploying manually to Vercel

Deploy from the directory containing this `package.json`. Keep the repository's `vercel.json` commands: install with `npm ci --no-audit --no-fund` and build with `npm run build`. The project uses the existing Vercel-targeted Nitro build configuration.

Before inviting people to use a production deployment, connect a PostgreSQL database such as Neon and add its server-side connection string as the Vercel project environment variable **`DATABASE_URL`** for every environment where rooms should work. Do not add the value to source files, the ZIP, or any `VITE_` browser variable. The signaling endpoint creates or updates its tables automatically for Neon; the included SQL migration keeps local PGLite schema aligned. If Vercel has no shared database configured, the app shell still loads and `/api/rtc` returns a clear 503 before the local PGLite fallback can start; rooms will not connect until the database is configured.

After adding or changing the environment variable, redeploy the Vercel project so the function runtime receives it. Confirm that the deployed `/api/rtc` returns an application response rather than a Vercel build/authentication page before sharing room links.

## Identity, moderation, privacy, and network behavior

- There is no sign-in or account. Each browser/device gets a separate local profile and device code. Profiles do not synchronize. Clearing that browser's storage resets the profile and its seven-day username-change timer; the timer is therefore a local safeguard, not an account-backed restriction.
- Room codes are bearer invites: anyone with a code or link can attempt to join. A room admits up to 50 participants, including its creator. This is a best-effort limit, not a promise of reliable 50-person voice: each browser connects directly to every other participant, and voice works best with eight or fewer people. Above eight, audio quality or connectivity may degrade.
- Only the person who created a room can kick or ban. The creator's random owner key stays in that browser; the server stores only its hash. A kick disconnects the browser's room sessions and allows rejoining after 30 seconds. A ban blocks the browser's private room identity from that room until the room has been inactive for 30 days. With no account, clearing site data or switching browsers/devices can evade a ban; clearing the creator's browser data also removes the local owner key and its moderation access.
- A separate random room identity is stored in the browser for ban checks; it is not the visible device code or display name. The server stores only a hash scoped to the room, not the raw identity. Each live room session also has a random credential that is never shared with peers; only its hash is stored, and it is required to poll, leave, or send signaling. Queued SDP/ICE is bound to both sender and recipient session hashes, so reusing a peer ID cannot receive stale signals. Knowing a participant's visible peer ID is not enough to control that session. Peer presence expires after about 30 seconds, SDP/ICE rendezvous rows after about 60 seconds, and inactive room/ban data is removed after 30 days without activity.
- The moderation-schema rollout expires legacy rooms without an owner credential and discards pending signaling rows that predate per-session binding. Existing room sessions/invites may need to be recreated after that one-time upgrade; device-local profiles remain untouched, and no audio or chat history is stored.
- Microphone audio and chat messages travel directly between connected room participants and are not recorded or stored by this app. Chat exists only in the current browser session: leaving or reloading clears it, and late joiners do not receive earlier messages. Display names are exchanged over the peer connection and are not written to the signaling database. Duplicate-name suffixes are temporary room labels and do not change the device profile.
- Direct WebRTC connections can reveal network-address information to other participants. The default configuration uses public STUN services and no TURN relay, so some restrictive networks may fail to connect. A TURN service would improve coverage but must be separately configured.
- Microphone access requires HTTPS (or localhost) and explicit browser permission. A visitor must press the join/create action before the browser asks for microphone access.

This ZIP contains source only. It does not create, configure, or deploy a Vercel project or database.
