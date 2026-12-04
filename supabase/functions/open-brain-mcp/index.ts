// supabase/functions/open-brain-mcp/index.ts
//
// An MCP (Model Context Protocol) server for your Open Brain. Any
// MCP-compatible AI — Claude Desktop today, others later — connects here
// and can search, list, or add thoughts in your database.
//
// The AI never talks to your database directly. It talks to this function
// using JSON-RPC 2.0 (the message format MCP uses), and this function is
// the only thing that holds your real database credentials.

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const MCP_ACCESS_KEY = Deno.env.get('MCP_ACCESS_KEY')!
const OWNER_USER_ID = Deno.env.get('OWNER_USER_ID')!

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

function json(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}

// The tools this server offers, described in the format MCP expects.
const TOOLS = [
  {
    name: 'search_thoughts',
    description:
      "Search the user's captured thoughts (notes, YouTube transcripts, PDFs, voice memos, web articles) for a keyword or phrase.",
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Word or phrase to search for' },
      },
      required: ['query'],
    },
  },
  {
    name: 'list_recent',
    description: "List the user's most recently captured thoughts.",
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'How many to return (default 10)' },
      },
    },
  },
  {
    name: 'add_thought',
    description: "Save a new thought to the user's brain.",
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'The text to save' },
      },
      required: ['content'],
    },
  },
]

function rpcResult(id: unknown, result: unknown) {
  return { jsonrpc: '2.0', id, result }
}
function rpcError(id: unknown, code: number, message: string) {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

// MCP tool results are returned as "content" blocks — this is the standard
// shape a tool's output takes.
function textResult(text: string) {
  return { content: [{ type: 'text', text }] }
}

async function searchThoughts(query: string) {
  const url = `${SUPABASE_URL}/rest/v1/thoughts?user_id=eq.${OWNER_USER_ID}&content=ilike.*${encodeURIComponent(query)}*&order=created_at.desc&limit=10&select=id,content,created_at`
  const res = await fetch(url, {
    headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}` },
  })
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}

async function listRecent(limit: number) {
  const url = `${SUPABASE_URL}/rest/v1/thoughts?user_id=eq.${OWNER_USER_ID}&order=created_at.desc&limit=${limit}&select=id,content,created_at`
  const res = await fetch(url, {
    headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}` },
  })
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}

async function addThought(content: string) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/thoughts`, {
    method: 'POST',
    headers: {
      apikey: SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    },
    body: JSON.stringify({ content, user_id: OWNER_USER_ID }),
  })
  if (!res.ok) throw new Error(await res.text())
  const [row] = await res.json()
  return row
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  // Check the access key before doing anything else — this is what stands
  // in for Supabase's normal login check, which we switched off for this
  // function (see --no-verify-jwt below).
  const authHeader = req.headers.get('Authorization') ?? ''
  const providedKey = authHeader.replace(/^Bearer\s+/i, '')
  if (!MCP_ACCESS_KEY || providedKey !== MCP_ACCESS_KEY) {
    return json(rpcError(null, -32001, 'Unauthorized'), 401)
  }

  let body: any
  try {
    body = await req.json()
  } catch {
    return json(rpcError(null, -32700, 'Parse error'), 400)
  }

  const { id, method, params } = body ?? {}

  try {
    if (method === 'initialize') {
      return json(
        rpcResult(id, {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'open-brain-mcp', version: '1.0.0' },
        })
      )
    }

    if (method === 'tools/list') {
      return json(rpcResult(id, { tools: TOOLS }))
    }

    if (method === 'tools/call') {
      const toolName = params?.name
      const args = params?.arguments ?? {}

      if (toolName === 'search_thoughts') {
        const rows = await searchThoughts(args.query ?? '')
        return json(rpcResult(id, textResult(JSON.stringify(rows, null, 2))))
      }
      if (toolName === 'list_recent') {
        const rows = await listRecent(args.limit ?? 10)
        return json(rpcResult(id, textResult(JSON.stringify(rows, null, 2))))
      }
      if (toolName === 'add_thought') {
        const row = await addThought(args.content ?? '')
        return json(rpcResult(id, textResult(JSON.stringify(row, null, 2))))
      }
      return json(rpcError(id, -32601, `Unknown tool: ${toolName}`))
    }

    // Any other MCP method (like notifications) we don't need to act on —
    // respond politely rather than error out.
    return json(rpcResult(id, {}))
  } catch (err) {
    return json(rpcError(id, -32000, String(err)))
  }
})