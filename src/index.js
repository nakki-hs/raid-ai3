const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...CORS_HEADERS
    }
  });
}

async function fetchWithTimeout(url, options, timeoutMs = 25000) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(id);
  }
}

async function callGroq(messages, env) {
  if (!env.GROQ_API_KEY) throw new Error("GROQ_API_KEY not configured");
  const model = env.GROQ_MODEL || "openai/gpt-oss-120b";
  const res = await fetchWithTimeout("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${env.GROQ_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ model, messages, temperature: 0.7 })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `Groq HTTP ${res.status}`);
  const reply = data?.choices?.[0]?.message?.content;
  if (!reply) throw new Error("Empty reply from Groq");
  return { reply: reply.trim(), provider: "groq" };
}

async function callGemini(messages, env) {
  if (!env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY not configured");
  const model = env.GEMINI_MODEL || "gemini-2.5-flash";
  const contents = messages
    .filter((m) => m.role !== "system")
    .map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: String(m.content || "") }]
    }));
  const systemMsg = messages.find((m) => m.role === "system");
  const body = { contents };
  if (systemMsg) {
    body.systemInstruction = { parts: [{ text: systemMsg.content }] };
  }
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;
  const res = await fetchWithTimeout(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `Gemini HTTP ${res.status}`);
  const reply = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("");
  if (!reply) throw new Error("Empty reply from Gemini");
  return { reply: reply.trim(), provider: "gemini" };
}

async function callOpenRouter(messages, env) {
  if (!env.OPENROUTER_API_KEY) throw new Error("OPENROUTER_API_KEY not configured");
  const model = env.OPENROUTER_MODEL || "openrouter/free";
  const res = await fetchWithTimeout("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${env.OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
      "HTTP-Referer": "https://raid-ai.workers.dev",
      "X-Title": "RAID.ai"
    },
    body: JSON.stringify({ model, messages })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `OpenRouter HTTP ${res.status}`);
  const reply = data?.choices?.[0]?.message?.content;
  if (!reply) throw new Error("Empty reply from OpenRouter");
  return { reply: reply.trim(), provider: "openrouter" };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/command") {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }
      if (request.method !== "POST") {
        return jsonResponse({ error: "Method not allowed" }, 405);
      }

      let payload;
      try {
        payload = await request.json();
      } catch {
        return jsonResponse({ error: "Invalid JSON payload" }, 400);
      }

      const prompt = String(payload?.prompt || "").trim();
      if (!prompt) {
        return jsonResponse({ error: "Prompt is required" }, 400);
      }

      const history = Array.isArray(payload?.history) ? payload.history.slice(-12) : [];
      const messages = [
        { role: "system", content: "You are RAID.ai, a sharp, concise, helpful AI assistant." },
        ...history,
        { role: "user", content: prompt }
      ];

      const providers = [callGroq, callGemini, callOpenRouter];
      const errors = [];

      for (const providerFn of providers) {
        try {
          const result = await providerFn(messages, env);
          return jsonResponse(result, 200);
        } catch (err) {
          errors.push(err?.message || String(err));
        }
      }

      return jsonResponse(
        { error: "All configured AI providers failed.", details: errors },
        502
      );
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response("Not Found", { status: 404 });
  }
};
