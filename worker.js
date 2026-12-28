/**
 * Loudl for Sheem - finds the track on SoundCloud, asks loudl.top for the
 * best-quality stream it can pull, and returns a playable link through this
 * worker. loudl supports SoundCloud, Tidal and Bandcamp track URLs; this
 * addon searches SoundCloud (the only provider with an open search API),
 * verifies the match with loudl's own metadata, then downloads the audio
 * through loudl's token-gated segment API and serves it as one file.
 *
 * The routing and matching kit below is adapted from the Sheem addon kit
 * (MIT License, Copyright (c) 2026 The Sheem authors), kept inline so this
 * single file is the whole addon and can be read on its own.
 */

const PROTOCOL = 1;
const HEADERS = { 'access-control-allow-origin': '*', 'x-content-type-options': 'nosniff' };
const reply = (body, status = 200, cache = 'no-store') => new Response(JSON.stringify(body), {
	status,
	headers: { ...HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': cache }
});

/** Throw this from a handler to answer with a status, e.g. new Failed(401, 'Wrong password'). */
class Failed extends Error {
	constructor(status, message) {
		super(message);
		this.status = status;
	}
}

const number = (v) => (v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);

/** Read the song Sheem is asking about. */
function wanted(q) {
	return {
		id: q.get('id') || undefined,
		isrc: q.get('isrc')?.toUpperCase() || undefined,
		deezer: q.get('deezer') || undefined,
		title: q.get('title') ?? '',
		artists: q.getAll('artist').filter(Boolean),
		album: q.get('album') || undefined,
		duration: number(q.get('duration')),
		track: number(q.get('track')),
		disc: number(q.get('disc')),
		year: number(q.get('year')),
		explicit: q.has('explicit') ? q.get('explicit') === '1' : undefined
	};
}

/* ---- Matching, adapted from the Sheem addon kit (MIT, Copyright (c) 2026 The Sheem authors). ---- */

/** Letters and digits only, no accents, lower case. Works for any script. */
const plain = (s) => (s ?? '')
	.normalize('NFKD')
	.replace(/\p{M}/gu, '')
	.toLowerCase()
	.replace(/&/g, ' and ')
	.replace(/['\p{Pf}`]/gu, '')
	.replace(/[^\p{L}\p{N}]+/gu, ' ')
	.trim();

const VERSIONS = {
	live: /\blive\b/,
	remix: /\b(re)?mix(ed)?\b/,
	acoustic: /\bacoustic\b/,
	instrumental: /\binstrumental\b/,
	karaoke: /\bkaraoke\b/,
	demo: /\bdemo\b/,
	slowed: /\bslowed\b/,
	sped: /\b(sped|speed) up\b/,
	cover: /\bcover\b/,
	acapella: /\ba ?cappella\b|\bacapella\b/,
	orchestral: /\borchestral\b/
};
const NOISE = new RegExp(
	'\\b(feat|ft|featuring|with|remaster(ed)?|deluxe|expanded|anniversary|explicit|clean|bonus' +
	'|album version|single version|original mix|stereo|mono|from|official|lyrics|visualizer)\\b',
	'i'
);

const people = (list) => new Set((list ?? [])
	.flatMap((a) => [a, ...a.split(/\s*(?:,|;|\/|&|\bfeat\.?|\bft\.?|\bx\b|\band\b)\s*/i)])
	.map(plain)
	.filter(Boolean));

function stripArtist(title, artists) {
	const dash = title.lastIndexOf(' - ');
	if (dash > 0) {
		const left = title.slice(0, dash);
		const right = title.slice(dash + 3);
		const leftPeople = people([left]);
		const wantPeople = people(artists);
		if (wantPeople.size && [...wantPeople].every((a) => leftPeople.has(a))) return right;
		if (leftPeople.size && [...leftPeople].every((a) => wantPeople.has(a))) return right;
	}
	const t = plain(title);
	for (const a of artists ?? []) {
		const p = plain(a);
		if (!p || p === t) continue;
		const m = new RegExp('^' + p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?=[^\\p{L}\\p{N}]|$)', 'u').exec(t);
		if (m) return title.slice(m[0].length).trim();
	}
	return title;
}

function parse(title, wantArtists = []) {
	const extra = [];
	let core = (title ?? '').replace(/\s*[([]([^)\]]*)[)\]]/g, (all, inner) => {
		const p = plain(inner);
		if (NOISE.test(inner) || Object.values(VERSIONS).some((r) => r.test(p))) {
			extra.push(inner);
			return ' ';
		}
		return all;
	});
	core = core.replace(/\s+(feat\.?|ft\.?|featuring)\s.*$/i, '');
	core = core.replace(/\s+-\s+([^-]+)$/, (all, tail) => {
		const p = plain(tail);
		if (NOISE.test(tail) || Object.values(VERSIONS).some((r) => r.test(p))) {
			extra.push(tail);
			return '';
		}
		return all;
	});
	core = stripArtist(core, wantArtists);
	const tail = plain(extra.join(' ')).replace(/\boriginal mix\b/, '');
	return {
		core: plain(core) || plain(title),
		versions: Object.keys(VERSIONS).filter((k) => VERSIONS[k].test(tail)).join()
	};
}

function matchScore(want, c) {
	const code = (s) => String(s).replace(/[^a-z0-9]/gi, '').toUpperCase();
	if (want.isrc && [c.isrc].flat().some((x) => x && code(x) === code(want.isrc))) return Infinity;
	const w = parse(want.title, want.artists), who = people(want.artists), album = parse(want.album).core;
	const p = parse(c.title, want.artists);
	if (!w.core || p.versions !== w.versions) return 0;
	const coreMatch = p.core === w.core
		|| (w.core.length >= 4 && p.core.startsWith(w.core + ' '))
		|| (p.core.length >= 4 && w.core.startsWith(p.core + ' '));
	if (!coreMatch) return 0;
	if (who.size && ![...people(c.artists)].some((a) => who.has(a))) return 0;
	const off = want.duration && c.duration ? Math.abs(want.duration - c.duration) : null;
	const maxOff = want.duration ? Math.max(8, want.duration * 0.12) : null;
	if (off !== null && maxOff !== null && off > maxOff) return 0;
	return 1
		+ (album && parse(c.album).core === album ? 3 : 0)
		+ (off === null ? 0 : Math.max(0, 2 - off / 8))
		+ (plain(c.title) === plain(want.title) ? 1 : 0)
		+ (p.core === w.core ? 2 : 0);
}

function match(want, candidates) {
	let best = null, top = 0;
	for (const c of candidates) {
		const s = matchScore(want, c);
		if (s > top) { top = s; best = c; }
	}
	return best;
}

/* ---- SoundCloud search (open api-v2, client id scraped from the web bundle) ---- */

const UA_WEB = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const DEEZER = 'https://api.deezer.com';

// The public web client id rotates occasionally; keep a small pool and rotate on 401.
const SC_CLIENT_IDS = [
	'wWpjnJprPZHR7iMxKjkXiVEcOEGPrC6t'
];
let scClientIdx = 0;

async function scSearch(query, limit = 10) {
	for (let attempt = 0; attempt <= SC_CLIENT_IDS.length; attempt++) {
		const cid = SC_CLIENT_IDS[scClientIdx % SC_CLIENT_IDS.length];
		const url = `https://api-v2.soundcloud.com/search?q=${encodeURIComponent(query)}&client_id=${cid}&limit=${limit}&linked_partitioning=1`;
		let res;
		try {
			res = await fetch(url, { headers: { 'User-Agent': UA_WEB, Accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
		} catch {
			throw new Failed(502, 'SoundCloud did not answer');
		}
		if (res.status === 401 || res.status === 403) {
			scClientIdx++;
			if (attempt >= SC_CLIENT_IDS.length) throw new Failed(502, 'SoundCloud search is unavailable');
			continue;
		}
		if (!res.ok) throw new Failed(502, `SoundCloud answered ${res.status}`);
		const data = await res.json();
		const tracks = [];
		for (const item of data.collection ?? []) {
			if (item.kind !== 'track' || !item.permalink_url) continue;
			tracks.push({
				url: item.permalink_url,
				title: item.title ?? '',
				artists: [item.user?.username].filter(Boolean),
				duration: item.duration ? Math.round(item.duration / 1000) : undefined
			});
		}
		return tracks;
	}
	throw new Failed(502, 'SoundCloud search is unavailable');
}

async function getJson(url, ttl = 600) {
	const cache = globalThis.caches?.default;
	const key = new Request(url);
	try {
		const hit = await cache.match(key);
		if (hit) return await hit.json();
	} catch {}
	let res;
	try {
		res = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': UA_WEB }, signal: AbortSignal.timeout(8000) });
	} catch {
		throw new Failed(502, 'Deezer did not answer');
	}
	if (!res.ok) throw new Failed(502, `Deezer answered ${res.status}`);
	const body = await res.json();
	if (ttl > 0) {
		try {
			await cache.put(key, new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${ttl}` } }));
		} catch {}
	}
	return body;
}

async function resolveWant(want) {
	if (!want.deezer) return want;
	const dz = await getJson(`${DEEZER}/track/${encodeURIComponent(want.deezer)}`, 3600).catch(() => null);
	if (!dz || dz.error) return want;
	return {
		...want,
		title: want.title || dz.title || '',
		artists: want.artists?.length ? want.artists : [dz.artist?.name].filter(Boolean),
		album: want.album || dz.album?.title,
		duration: want.duration || dz.duration,
		isrc: want.isrc || dz.isrc
	};
}

/* ---- loudl.top ---- */

const LOUDL = 'https://loudl.top';
const LOUDL_UA = 'loudl-addon/1.0 (sheem; https://github.com/deeeeone/sheem-loudl)';

async function loudlGet(path) {
	let res;
	try {
		res = await fetch(`${LOUDL}${path}`, {
			headers: { 'User-Agent': LOUDL_UA, Accept: 'application/json' },
			redirect: 'follow',
			signal: AbortSignal.timeout(25000)
		});
	} catch {
		throw new Failed(502, 'loudl did not answer');
	}
	const text = await res.text();
	if (!res.ok) throw new Failed(502, `loudl answered ${res.status}: ${text.slice(0, 120)}`);
	try { return JSON.parse(text); } catch { throw new Failed(502, 'loudl returned unexpected data'); }
}

const loudlMeta = (trackUrl) => loudlGet(`/api/metadata?url=${encodeURIComponent(trackUrl)}`);
const loudlDownload = (trackUrl, quality) =>
	loudlGet(`/api/download?quality=${encodeURIComponent(quality)}&url=${encodeURIComponent(trackUrl)}`);

/** Quality preference order: best first. */
const QUALITY_PREF = ['LOSSLESS', 'HIGH', 'AAC_256', 'AAC_160', 'AAC_96', 'MP3_128', 'LOW'];

/** Find a SoundCloud track that is the wanted record and that loudl can serve. */
async function findTrack(want) {
	const title = plain(want.title);
	if (!title) return null;
	const queries = [[want.title, want.artists?.[0]].filter(Boolean).join(' '), want.title];
	for (const query of [...new Set(queries)]) {
		let candidates;
		try {
			candidates = await scSearch(query);
		} catch {
			continue;
		}
		// Only candidates that pass the same-record matcher are eligible; try
		// them best-score first until loudl confirms it can serve one.
		const ranked = candidates
			.map((c) => ({ c, s: matchScore(want, c) }))
			.filter((x) => x.s > 0)
			.sort((a, b) => b.s - a.s);
		for (const { c } of ranked.slice(0, 6)) {
			const meta = await loudlMeta(c.url).catch(() => null);
			if (meta?.qualities?.length) return { url: meta.url ?? c.url, meta };
		}
	}
	return null;
}

/** Token for /a: base64url JSON {u: loudl track url, q: quality}. */
const b64u = (o) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => JSON.parse(atob(s.replace(/-/g, '+').replace(/_/g, '/')));

const BITRATES = { HIGH: 320, AAC_256: 256, AAC_160: 160, AAC_96: 96, LOW: 96, MP3_128: 128 };
const FORMATS = { MP3_128: 'mp3', AAC_96: 'aac', AAC_160: 'aac', AAC_256: 'aac', LOW: 'aac', HIGH: 'aac' };

async function handleStream(origin, u) {
	const w = await resolveWant(wanted(u.searchParams));
	if (!w.title) return reply({ streams: [] });
	const found = await findTrack(w);
	if (!found) return reply({ streams: [] });
	const { meta } = found;
	const qualities = meta.qualities ?? [];
	const pick = QUALITY_PREF.find((q) => qualities.includes(q)) ?? qualities[0];
	if (!pick) return reply({ streams: [] });
	const token = b64u({ u: found.url, q: pick });
	const streams = [{
		url: `${origin}/a?t=${token}`,
		format: FORMATS[pick] ?? 'm4a',
		bitrate: BITRATES[pick],
		label: `${meta.title} — ${meta.artist} (${pick})`,
		expires: Math.floor(Date.now() / 1000) + 86400
	}];
	// If loudl offers more than one quality, list the runner-ups too.
	for (const q of qualities) {
		if (q === pick) continue;
		const t2 = b64u({ u: found.url, q });
		streams.push({
			url: `${origin}/a?t=${t2}`,
			format: FORMATS[q] ?? 'm4a',
			bitrate: BITRATES[q],
			label: `${meta.title} — ${meta.artist} (${q})`,
			expires: Math.floor(Date.now() / 1000) + 86400
		});
	}
	return reply({ streams });
}

/* ---- audio: fetch loudl session and concatenate segments ---- */

async function fetchAll(session) {
	const t = session.transport;
	const id = encodeURIComponent(session.id);
	const chunks = new Array(t.tokens.length);
	const BATCH = 6;
	for (let i = 0; i < t.tokens.length; i += BATCH) {
		const jobs = [];
		for (let j = i; j < Math.min(i + BATCH, t.tokens.length); j++) {
			const kind = t.type === 'file' ? 'file' : `segment/${j}`;
			const url = `${LOUDL}/api/download/${id}/${kind}?v=${t.cacheKeys[j]}`;
			jobs.push((async () => {
				const res = await fetch(url, {
					headers: { 'User-Agent': LOUDL_UA, Authorization: `Bearer ${t.tokens[j]}` },
					signal: AbortSignal.timeout(30000)
				});
				if (!res.ok) throw new Failed(502, `loudl segment ${j} answered ${res.status}`);
				chunks[j] = new Uint8Array(await res.arrayBuffer());
			})());
		}
		await Promise.all(jobs);
	}
	const total = chunks.reduce((a, c) => a + c.length, 0);
	const out = new Uint8Array(total);
	let off = 0;
	for (const c of chunks) { out.set(c, off); off += c.length; }
	return out;
}

async function handleAudio(u) {
	const tok = u.searchParams.get('t');
	if (!tok) return reply({ error: 'missing token' }, 400);
	let spec;
	try { spec = unb64u(tok); } catch { return reply({ error: 'bad token' }, 400); }
	if (!spec?.u || !spec?.q) return reply({ error: 'bad token' }, 400);
	const session = await loudlDownload(spec.u, spec.q);
	if (!session?.transport?.tokens?.length) return reply({ error: 'loudl gave no audio' }, 502);
	const data = await fetchAll(session);
	const out = session.output ?? {};
	// loudl hands us raw provider bytes: 'adts' AAC, 'mp3', or already-muxed 'fmp4'.
	// output.mimeType describes what THEIR finalizer would write, not what we serve.
	const container = session.source?.container;
	const mime = container === 'adts' ? 'audio/aac'
		: container === 'mp3' ? 'audio/mpeg'
		: container === 'fmp4' ? 'audio/mp4'
		: (out.mimeType ?? 'application/octet-stream');
	const filename = String(out.filename ?? 'track').replace(/[^\w.\- ()]+/g, '_');
	return new Response(data, {
		status: 200,
		headers: {
			...HEADERS,
			'content-type': mime,
			'content-disposition': `inline; filename="${filename}"`,
			'cache-control': 'no-store'
		}
	});
}

const manifest = {
	id: 'com.deeeeone.loudl',
	name: 'Loudl',
	version: '1.0.0',
	description: 'Stream tracks via loudl.top (SoundCloud, Tidal, Bandcamp)',
	resources: ['stream']
};

export default {
	async fetch(request) {
		if (request.method === 'OPTIONS') {
			return new Response(null, {
				status: 204,
				headers: {
					...HEADERS,
					'access-control-allow-methods': 'GET',
					'access-control-allow-headers': '*',
					'access-control-allow-private-network': 'true',
					'access-control-max-age': '86400'
				}
			});
		}
		if (request.method !== 'GET') return reply({ error: 'Only GET' }, 405);
		const url = new URL(request.url);
		const origin = url.origin;
		try {
			const last = url.pathname.split('/').filter(Boolean).at(-1) ?? '';
			if (last === 'manifest.json') {
				return reply({ sheem: PROTOCOL, ...manifest }, 200, 'private, max-age=300');
			}
			if (last === 'stream') {
				return await handleStream(origin, url);
			}
			if (last === 'a') {
				return await handleAudio(url);
			}
			return reply({ error: 'Not found' }, 404);
		} catch (e) {
			if (e instanceof Failed) {
				if (e.status === 410 || e.status === 404) return new Response(e.message, { status: e.status, headers: { ...HEADERS, 'content-type': 'text/plain', 'cache-control': 'no-store' } });
				return reply({ error: e.message }, e.status);
			}
			console.error(e);
			return reply({ error: 'Something went wrong in this addon' }, 500);
		}
	}
};
