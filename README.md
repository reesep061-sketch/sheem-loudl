# sheem-loudl

Sheem addon that streams tracks through [loudl.top](https://loudl.top) — a
 downloader supporting SoundCloud, Tidal and Bandcamp track URLs.

## How it works

1. Sheem asks for a stream by title/artist (and Deezer id when available).
2. The addon searches SoundCloud via the public `api-v2` endpoint, matches
   the result to the wanted recording, then confirms the track is servable
   through loudl's `/api/metadata`.
3. For each quality loudl offers, it returns a `/a?t=…` URL on this worker.
4. When Sheem fetches that URL, the worker creates a loudl download session
   (`/api/download?quality=…`), pulls every authorized segment, concatenates
   them, and serves one playable file.

loudl sessions are short-lived, so the audio endpoint mints a fresh session
per request; nothing is cached server-side.

## Develop

```sh
npm install
npx wrangler dev
```

## Deploy

```sh
npx wrangler deploy
```

Manifest id: `com.deeeeone.loudl`
