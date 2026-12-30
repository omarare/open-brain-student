// supabase/functions/capture-youtube/index.ts
//
// YouTube hides subtitles from anything that looks like a server, which is
// exactly what this function is. So it tries, in order:
//   1. Supadata — a transcript service that fetches from a real home
//      connection instead of a datacenter. Uses SUPADATA_API_KEY if set.
//   2. Innertube — YouTube's own internal app API, pretending to be the
//      iPhone app, then the Android app.
//   3. The video's description — if nothing else works, better than
//      nothing, and clearly labeled as such.

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!
const SUPADATA_API_KEY = Deno.env.get('SUPADATA_API_KEY') ?? ''

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}

function decodeEntities(text: string): string {
  const map: Record<string, string> = {
    '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'",
    '&nbsp;': ' ', '&rsquo;': '\u2019', '&lsquo;': '\u2018',
    '&rdquo;': '\u201d', '&ldquo;': '\u201c', '&mdash;': '\u2014', '&ndash;': '\u2013',
  }
  return text.replace(/&[a-zA-Z#0-9]+;/g, (m) => map[m] ?? m)
}

function extractVideoId(url: string): string | null {
  const m = url.match(
    /(?:youtube\.com\/.*[?&]v=|youtu\.be\/|youtube\.com\/embed\/|youtube\.com\/shorts\/)([A-Za-z0-9_-]{11})/
  )
  if (m) return m[1]
  if (/^[A-Za-z0-9_-]{11}$/.test(url.trim())) return url.trim()
  return null
}

async function fetchTitle(videoId: string): Promise<string> {
  try {
    const res = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent('https://www.youtube.com/watch?v=' + videoId)}&format=json`,
      { signal: AbortSignal.timeout(8000) }
    )
    if (!res.ok) return `Video ${videoId}`
    const info = await res.json()
    return decodeEntities(info.title ?? `Video ${videoId}`)
  } catch {
    return `Video ${videoId}`
  }
}

async function fromSupadata(videoId: string): Promise<{ text: string } | null> {
  if (!SUPADATA_API_KEY) return null
  try {
    const res = await fetch(
      `https://api.supadata.ai/v1/youtube/transcript?videoId=${videoId}&lang=en`,
      { headers: { 'x-api-key': SUPADATA_API_KEY }, signal: AbortSignal.timeout(20000) }
    )
    if (!res.ok) return null // a 402 here usually just means the free quota is spent
    const data = await res.json()
    const segments = data?.content
    if (!Array.isArray(segments) || segments.length === 0) return null
    const text = segments.map((s: any) => s.text).join(' ').trim()
    return text ? { text } : null
  } catch {
    return null
  }
}

async function fromInnertube(videoId: string): Promise<{ text: string } | { description: string } | null> {
  const clients = [
    { clientName: 'IOS', clientVersion: '19.29.1', ua: 'com.google.ios.youtube/19.29.1 (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X)' },
    { clientName: 'ANDROID', clientVersion: '20.10.38', ua: 'com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip' },
  ]

  let fallbackDescription: string | null = null
  let fallbackKeywords: string[] | null = null

  for (const client of clients) {
    try {
      const res = await fetch('https://www.youtube.com/youtubei/v1/player', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': client.ua },
        body: JSON.stringify({
          videoId,
          context: { client: { clientName: client.clientName, clientVersion: client.clientVersion } },
        }),
        signal: AbortSignal.timeout(15000),
      })
      if (!res.ok) continue
      const data = await res.json()

      if (fallbackDescription === null) {
        fallbackDescription = data?.videoDetails?.shortDescription ?? null
        fallbackKeywords = data?.videoDetails?.keywords ?? null
      }

      const tracks = data?.captions?.playerCaptionsTracklistRenderer?.captionTracks
      if (!Array.isArray(tracks) || tracks.length === 0) continue

      const track =
        tracks.find((t: any) => t.languageCode === 'en' && t.kind !== 'asr') ??
        tracks.find((t: any) => t.languageCode === 'en') ??
        tracks.find((t: any) => t.languageCode?.startsWith('en')) ??
        tracks[0]

      const trackRes = await fetch(track.baseUrl, { signal: AbortSignal.timeout(12000) })
      if (!trackRes.ok) continue
      const xml = await trackRes.text()
      const lines = [...xml.matchAll(/<text[^>]*>([\s\S]*?)<\/text>/g)].map((m) => decodeEntities(m[1]))
      const text = lines.join(' ').replace(/\s+/g, ' ').trim()
      if (text) return { text }
    } catch {
      continue
    }
  }

  if (fallbackDescription) {
    const keywordsLine = fallbackKeywords?.length ? `\n\nKeywords: ${fallbackKeywords.join(', ')}` : ''
    return { description: fallbackDescription + keywordsLine }
  }
  return null
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    const authHeader = req.headers.get('Authorization') ?? ''
    const userCheck = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { Authorization: authHeader, apikey: ANON_KEY },
    })
    if (!userCheck.ok) return json({ error: 'Not signed in' }, 401)
    const user = await userCheck.json()
    if (!user?.id) return json({ error: 'Not signed in' }, 401)

    const { url } = await req.json()
    if (!url || typeof url !== 'string') return json({ error: 'Missing url' }, 400)
    const videoId = extractVideoId(url)
    if (!videoId) return json({ error: 'That does not look like a YouTube link' }, 400)

    const title = await fetchTitle(videoId)

    const supadataResult = await fromSupadata(videoId)
    const innertubeResult = supadataResult ? null : await fromInnertube(videoId)

    let text: string
    let hasTranscript: boolean
    let fetchedVia: string
    let sourceKind: string

    if (supadataResult) {
      text = supadataResult.text
      hasTranscript = true
      fetchedVia = 'supadata'
      sourceKind = 'youtube_transcript'
    } else if (innertubeResult && 'text' in innertubeResult) {
      text = innertubeResult.text
      hasTranscript = true
      fetchedVia = 'innertube'
      sourceKind = 'youtube_transcript'
    } else if (innertubeResult && 'description' in innertubeResult) {
      text = innertubeResult.description
      hasTranscript = false
      fetchedVia = 'description'
      sourceKind = 'youtube_description'
    } else {
      return json(
        { error: 'Could not get a transcript or description — the video may be private, age-restricted, or region-locked' },
        422
      )
    }

    const preview = text.slice(0, 4000)
    const contentPrefix = hasTranscript ? '📹 YouTube' : '📹 YouTube (no transcript — using description)'

    const insertRes = await fetch(`${SUPABASE_URL}/rest/v1/thoughts?on_conflict=dedup_key,user_id`, {
      method: 'POST',
      headers: {
        apikey: SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=representation',
      },
      body: JSON.stringify({
        content: `${contentPrefix}: ${title}\n\n${preview}`,
        user_id: user.id,
        metadata: { video_id: videoId, video_url: url, has_transcript: hasTranscript, fetched_via: fetchedVia },
      }),
    })
    if (!insertRes.ok) return json({ error: `Could not save: ${await insertRes.text()}` }, 500)
    const [thought] = await insertRes.json()

    try {
      await fetch(`${SUPABASE_URL}/rest/v1/thought_sources`, {
        method: 'POST',
        headers: {
          apikey: SERVICE_ROLE_KEY,
          Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          thought_id: thought.id,
          user_id: user.id,
          source_text: text.slice(0, 50000),
          source_kind: sourceKind,
          char_count: text.length,
          truncated: text.length > 50000,
        }),
      })
    } catch (_e) {
      // ignore — thought is already saved
    }

    return json({ ok: true, title, has_transcript: hasTranscript, fetched_via: fetchedVia, preview: preview.slice(0, 240) })
  } catch (err) {
    const msg = String(err)
    return json({ error: msg.includes('timeout') ? 'Timed out talking to YouTube' : msg }, 500)
  }
})