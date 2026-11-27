// LAB NOTE：把作品的「筆記／心得」整理成 2～4 則原文摘錄（Supabase Edge Function）
//
// 為什麼放在後端：API Key 不能出現在前端（index.html 是公開的）。
// 前端只會呼叫這個函式，Key 只存在 Supabase 的 secrets 裡。
//
// 部署（只需做一次）：
//   supabase functions deploy lab-note
//   supabase secrets set GEMINI_API_KEY=你的免費金鑰（https://aistudio.google.com/apikey）
//   （可選）supabase secrets set GEMINI_MODEL=gemini-2.5-flash
//
// 沒部署也沒關係：前端會自動改用「本機規則摘錄」（完全免費、不需任何設定）。
//
// 安全：只有「已登入」的使用者可以呼叫（匿名／訪客的 anon key 會被擋下），避免有人拿你的額度。
// 防斷章取義：模型回傳的每一則都會在這裡驗證——對應原文必須真的出現在心得裡，
// 摘錄的每一段也必須逐字出自對應原文，驗證不過的整則丟掉。

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const CATS = ["演技", "劇本", "角色", "導演", "劇情", "整體感想"];
const MAX_NOTE = 6000;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const norm = (s: string) => s.replace(/\s+/g, "");

const SYSTEM = `你是「原文摘錄整理員」，不是影評寫手。使用者會給你一部電視劇的個人觀後心得，請從中挑出重要觀察並「原文摘錄」。

規則（非常重要）：
1. 只能摘錄，不能改寫。excerpt 只能由 source 裡「逐字出現」的片段組成；可以刪節，被刪掉的地方用「…」連接。
2. 不可改變原意、立場、語氣強度，不可自行添加任何觀點、評價或總結。
3. 保留原本的口語、吐槽、語助詞與標點風格，不要潤飾成制式影評。
4. source 必須是心得裡「連續、逐字」的原文片段（一到數句），用來讓使用者核對有沒有斷章取義。
5. category 只能是：演技、劇本、角色、導演、劇情、整體感想。
6. 挑「最能代表這份心得」的重要觀察；盡量不同類別，不要重複同一句。
7. 只輸出 JSON，不要任何其他文字：{"items":[{"category":"演技","source":"…","excerpt":"…"}]}`;

// 使用 Google Gemini 的免費額度（在 Google AI Studio 申請金鑰，不需要信用卡）。
async function askModel(userContent: string): Promise<string> {
  const key = Deno.env.get("GEMINI_API_KEY");
  if (!key) throw new Error("伺服器尚未設定 GEMINI_API_KEY");
  const model = Deno.env.get("GEMINI_MODEL") ?? "gemini-2.5-flash";
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "x-goog-api-key": key, "content-type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM }] },
      contents: [{ role: "user", parts: [{ text: userContent }] }],
      generationConfig: { temperature: 0.2, responseMimeType: "application/json", maxOutputTokens: 2000 },
    }),
  });
  if (r.status === 429) throw new Error("AI 免費額度暫時用完（每分鐘／每日上限），請稍後再試");
  if (!r.ok) throw new Error("AI 服務暫時無法使用（" + r.status + "）");
  const j = await r.json();
  return (j.candidates?.[0]?.content?.parts ?? []).map((c: { text?: string }) => c.text ?? "").join("");
}

function parseItems(text: string): Array<{ category: string; source: string; excerpt: string }> {
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  if (a < 0 || b < a) return [];
  try {
    const j = JSON.parse(text.slice(a, b + 1));
    return Array.isArray(j.items) ? j.items : [];
  } catch {
    return [];
  }
}

// 驗證：來源在原文內、摘錄逐字出自來源。通過才放行。
function validate(items: ReturnType<typeof parseItems>, note: string) {
  const n = norm(note);
  return items.filter((it) => {
    if (!it || typeof it.source !== "string" || typeof it.excerpt !== "string") return false;
    if (!CATS.includes(it.category)) return false;
    const src = norm(it.source);
    if (!src || !n.includes(src)) return false;
    const parts = it.excerpt.split(/[…⋯]+|\.{3,}/).map(norm).filter(Boolean);
    return parts.length > 0 && parts.every((p) => src.includes(p));
  }).map((it) => ({ category: it.category, source: it.source.trim(), excerpt: it.excerpt.trim() }));
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    // 只允許登入的使用者
    const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
    });
    const { data: { user } } = await sb.auth.getUser();
    if (!user) return json({ error: "請先登入後再使用 AI 整理" }, 401);

    const body = await req.json();
    const note = String(body.note ?? "").slice(0, MAX_NOTE);
    if (!note.trim()) return json({ error: "這部劇沒有心得內容" }, 400);
    const name = String(body.name ?? "").slice(0, 100);
    const one = body.mode === "one";

    let ask = `作品：${name}\n\n【心得全文】\n${note}\n\n`;
    if (one) {
      const exclude = Array.isArray(body.exclude) ? body.exclude.map((x: unknown) => String(x).slice(0, 400)) : [];
      const cat = CATS.includes(body.category) ? body.category : "";
      ask += `請只挑 1 則重要觀察${cat ? `，優先類別「${cat}」（心得裡沒有相關內容就換別的類別）` : ""}。` +
        (exclude.length ? `\n不要重複以下已選過的內容：\n${exclude.map((x: string) => "- " + x).join("\n")}` : "");
    } else {
      ask += "請挑 2～4 則重要觀察（心得很短時可以只有 1～2 則）。";
    }

    let items = validate(parseItems(await askModel(ask)), note);
    if (!items.length) items = validate(parseItems(await askModel(ask)), note); // 驗證沒過，重試一次
    items = items.slice(0, one ? 1 : 4);
    if (!items.length) return json({ error: "AI 整理結果沒有通過原文比對，請再按一次重新生成" }, 422);
    return json({ items });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : "AI 整理失敗" }, 500);
  }
});
