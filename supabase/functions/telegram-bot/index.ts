const TELEGRAM_BOT_TOKEN = Deno.env.get('TELEGRAM_BOT_TOKEN')!
const OWNER_USER_ID = Deno.env.get('OWNER_USER_ID')!
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

async function sendTelegramMessage(chatId: number, text: string) {
  await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text }),
  })
}

async function saveThought(text: string) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/thoughts?on_conflict=dedup_key,user_id`, {
    method: 'POST',
    headers: {
      apikey: SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=representation',
    },
    body: JSON.stringify({ content: text, user_id: OWNER_USER_ID }),
  })
  if (!res.ok) throw new Error(`Insert failed: ${await res.text()}`)
  return res.json()
}

async function searchThoughts(query: string) {
  const url = `${SUPABASE_URL}/rest/v1/thoughts?user_id=eq.${OWNER_USER_ID}&content=ilike.*${encodeURIComponent(query)}*&order=created_at.desc&limit=5`
  const res = await fetch(url, {
    headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}` },
  })
  if (!res.ok) throw new Error(`Search failed: ${await res.text()}`)
  return res.json()
}

async function recentThoughts() {
  const url = `${SUPABASE_URL}/rest/v1/thoughts?user_id=eq.${OWNER_USER_ID}&order=created_at.desc&limit=5`
  const res = await fetch(url, {
    headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}` },
  })
  if (!res.ok) throw new Error(`Recent failed: ${await res.text()}`)
  return res.json()
}

function formatThoughtsList(thoughts: any[]): string {
  if (!thoughts || thoughts.length === 0) return 'Nothing found.'
  return thoughts
    .map((t, i) => {
      const date = new Date(t.created_at).toLocaleString('en-US', {
        month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
      })
      return `${i + 1}. ${t.content}\n   (${date})`
    })
    .join('\n\n')
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    const update = await req.json()
    const message = update.message
    if (!message || !message.text) {
      return new Response('ok', { headers: corsHeaders })
    }

    const chatId = message.chat.id
    const text: string = message.text.trim()

    try {
      if (text.startsWith('/search') || text.startsWith('?')) {
        const query = text.replace(/^\/search/, '').replace(/^\?/, '').trim()
        if (!query) {
          await sendTelegramMessage(chatId, 'Tell me what to search for — e.g. /search coffee')
        } else {
          const results = await searchThoughts(query)
          await sendTelegramMessage(chatId, `Found ${results.length} result(s):\n\n${formatThoughtsList(results)}`)
        }
      } else if (text.startsWith('/recent')) {
        const results = await recentThoughts()
        await sendTelegramMessage(chatId, `Your last ${results.length} thought(s):\n\n${formatThoughtsList(results)}`)
      } else {
        await saveThought(text)
        await sendTelegramMessage(chatId, '✓ Saved to your brain')
      }
    } catch (innerErr) {
      console.error(innerErr)
      await sendTelegramMessage(chatId, '✗ Something went wrong saving or searching that. Try again in a moment.')
    }

    return new Response('ok', { headers: corsHeaders })
  } catch (err) {
    console.error('Fatal error:', err)
    return new Response('ok', { headers: corsHeaders })
  }
})