// LAB NOTE：把作品的「筆記／心得」整理成 2～4 則原文摘錄（Supabase Edge Function）
//
// 為什麼放在後端：API Key 不能出現在前端（index.html 是公開的）。
// 前端只會呼叫這個函式，Key 只存在 Supabase 的 secrets 裡。
//
// 部署（只需做一次）：
//   supabase functions deploy lab-note
//   supabase secrets set GEMINI_API_KEY=你的免費金鑰（https://aistudio.google.com/apikey）
//   （可選）supabase secrets set GEMINI_MODEL=模型名稱（不設定會自動使用最新的 Flash）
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
// 模型名稱會隨 Google 改版而下架（舊名字會回 404），所以：
//   1. 預設用永遠指向最新 Flash 的別名 gemini-flash-latest（也可以用 GEMINI_MODEL 這個 secret 指定）
//   2. 如果仍然 404，就向 Google 查詢「目前可用的模型清單」，自動挑最新的 Flash 再試一次
let cachedModel: string | null = null;
const API = "https://generativelanguage.googleapis.com/v1beta";

async function callGemini(model: string, key: string, system: string, userContent: string, think = false): Promise<Response> {
  const gc: Record<string, unknown> = { temperature: 0.2, responseMimeType: "application/json", maxOutputTokens: 4000 };
  if (!think) gc.thinkingConfig = { thinkingBudget: 0 };   // 不要「深度思考」，否則很慢
  const send = (cfg: Record<string, unknown>) => fetch(`${API}/models/${model}:generateContent`, {
    method: "POST",
    headers: { "x-goog-api-key": key, "content-type": "application/json" },
    signal: AbortSignal.timeout(25000),                     // 單次最多等 25 秒，不會無限卡住
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text: userContent }] }],
      generationConfig: cfg,
    }),
  });
  try {
    let r = await send(gc);
    if (r.status === 400 && gc.thinkingConfig) { delete gc.thinkingConfig; r = await send(gc); }  // 此模型不支援關閉思考
    return r;
  } catch (_e) {
    return new Response("timeout", { status: 504 });
  }
}

async function discoverModel(key: string): Promise<string | null> {
  const r = await fetch(`${API}/models?pageSize=200`, { headers: { "x-goog-api-key": key } });
  if (!r.ok) return null;
  const j = await r.json();
  const cands: Array<{ name: string; ver: number }> = [];
  for (const m of (j.models ?? []) as Array<{ name: string; supportedGenerationMethods?: string[] }>) {
    if (!m.supportedGenerationMethods?.includes("generateContent")) continue;
    const mm = /^models\/(gemini-(\d+(?:\.\d+)?)-flash)$/.exec(m.name);   // 只要標準 Flash，排除 lite／image／tts 等變體
    if (mm) cands.push({ name: mm[1], ver: parseFloat(mm[2]) });
  }
  cands.sort((a, b) => b.ver - a.ver);
  return cands[0]?.name ?? null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function askModel(userContent: string, system: string = SYSTEM): Promise<string> {
  const key = Deno.env.get("GEMINI_API_KEY");
  if (!key) throw new Error("伺服器尚未設定 GEMINI_API_KEY");
  const pinned = Deno.env.get("GEMINI_MODEL");
  let model = pinned ?? cachedModel ?? "gemini-flash-latest";
  // 503／500／504 通常是 Google 免費伺服器暫時太忙：同一個模型重試幾次，還是忙就改用較輕量的模型
  const models = [model, ...(pinned ? [] : ["gemini-flash-lite-latest"])];
  let r: Response | null = null;
  for (const m of models) {
    model = m;
    for (let attempt = 0; attempt < 2; attempt++) {
      r = await callGemini(m, key, system, userContent);
      if (r.status === 404 && !pinned && m === models[0]) {
        const found = await discoverModel(key);          // 模型名稱被下架：查目前可用的 Flash
        if (found && found !== m) { cachedModel = found; r = await callGemini(found, key, system, userContent); model = found; }
      }
      if (![500, 503, 504].includes(r.status)) break;
      await sleep(1000);
    }
    if (r && ![500, 503, 504, 404].includes(r.status)) break;
  }
  if (!r) throw new Error("AI 服務沒有回應");
  if (r.status === 429) throw new Error("AI 免費額度暫時用完（每分鐘／每日上限），請稍後再試");
  if (r.status === 400 || r.status === 403) throw new Error("AI 金鑰無效或沒有權限（" + r.status + "），請確認 GEMINI_API_KEY");
  if (r.status === 503 || r.status === 500 || r.status === 504) throw new Error("Google 的免費 AI 伺服器目前太忙（" + r.status + "），已自動重試仍不行，請過幾分鐘再按一次");
  if (!r.ok) throw new Error("AI 服務暫時無法使用（" + r.status + "，模型 " + model + "）");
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

// ---- 錯字／不通順檢查：只「標出」，不改寫。前端會先給使用者確認，確認後才真的修改 ----
const TYPO_SYSTEM = `你是「心得校對員」，不是編輯。使用者會給你一段電視劇的個人觀後心得，請逐句仔細讀完，標出兩種問題，不要修改文章：

kind = "typo"（錯字）：錯別字、同音字／形近字用錯（例如把「劇情」打成「局情」）、手滑打錯、漏字、多字、重複字、注音符號誤用、「的／得／地」「在／再」這類明確用錯的字。
kind = "unclear"（不通順）：語病、詞語搭配怪、語序錯誤、贅詞、缺了主詞或動詞讓人讀不懂、前後句接不起來。給一個「最小改動」的建議寫法。

規則（非常重要）：
1. 要非常仔細：一句一句、一個字一個字讀，寧可多標也不要漏掉明顯的錯字。特別留意這些常見問題：的／得／地、在／再、做／作、那／哪、他／她／它、以／已、象／像、帶／戴、座／坐、必須／必需、即／既、因該／應該、同音字（例如「劇請」「演計」「角式」）、形近字、少打或多打一個字、重複字、被打錯的注音符號、中英文夾雜時的拼字錯誤（英文單字拼錯也要標）、人名／劇名前後不一致。拿不準是不是錯字、而且不影響閱讀時，才不要列。
2. 不要當成問題：口語、吐槽、語助詞、網路用語、刻意的誇張或搞笑寫法、顏文字（例如 ^^、(?)）、標點風格、韓文／英文／人名／劇名、個人用詞偏好。保留作者的語氣，不要改寫成書面語或制式影評。
3. wrong 必須是心得裡「逐字」出現的片段，要包含被改動處前後各 2～6 個字的上下文，並且在全文中只出現一次；right 是同一片段改正後的樣子。typo 只能差在被改的那幾個字，其餘必須完全相同；unclear 也要盡量少改，其餘保持原樣。
4. reason 用 15 字以內說明（例如「「局情」應為「劇情」」「語句不通順」）。
5. 沒有問題就回傳空陣列。
6. 只輸出 JSON，不要任何其他文字：{"fixes":[{"kind":"typo","wrong":"…","right":"…","reason":"…"}]}`;

function validateFixes(fixes: unknown, note: string) {
  if (!Array.isArray(fixes)) return [];
  const out: Array<{ kind: string; wrong: string; right: string; reason: string }> = [];
  for (const f of fixes as Array<Record<string, unknown>>) {
    if (!f || typeof f.wrong !== "string" || typeof f.right !== "string") continue;
    const wrong = f.wrong, right = f.right;
    const kind = f.kind === "unclear" ? "unclear" : "typo";
    if (!wrong || wrong === right || wrong.length > 80 || right.length > 100) continue;
    if (note.split(wrong).length - 1 !== 1) continue;            // 必須在原文中出現且只出現一次
    if (kind === "typo") {
      // 錯字只准小幅修改：頭尾相同的部分之外，被改動的字不能超過 4 個
      let p = 0;
      while (p < wrong.length && p < right.length && wrong[p] === right[p]) p++;
      let q = 0;
      while (q < wrong.length - p && q < right.length - p && wrong[wrong.length - 1 - q] === right[right.length - 1 - q]) q++;
      if (wrong.length - p - q > 4 || right.length - p - q > 4) continue;
    }
    out.push({ kind, wrong, right, reason: typeof f.reason === "string" ? f.reason.slice(0, 30) : "" });
  }
  return out.slice(0, 40);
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

    if (body.mode === "typo") {
      // 長心得一次看不仔細：依段落切成約 500 字一塊，每塊各檢查一次（同時進行），再合併
      const chunks: string[] = [];
      let cur = "";
      for (const par of note.split(/\n/)) {
        if (cur && cur.length + par.length > 500) { chunks.push(cur); cur = ""; }
        cur += (cur ? "\n" : "") + par;
        while (cur.length > 700) { chunks.push(cur.slice(0, 600)); cur = cur.slice(600); }
      }
      if (cur.trim()) chunks.push(cur);
      const results = await Promise.all(chunks.slice(0, 8).map(async (c) => {
        try {
          const raw = await askModel(`【這是心得的其中一段，請逐字逐句檢查】\n${c}`, TYPO_SYSTEM);
          const a = raw.indexOf("{"), b = raw.lastIndexOf("}");
          const parsed = JSON.parse(raw.slice(a, b + 1)) as { fixes?: unknown };
          return validateFixes(parsed.fixes, note);
        } catch { return []; }
      }));
      const seen = new Set<string>();
      const all = results.flat().filter((f) => (seen.has(f.wrong) ? false : (seen.add(f.wrong), true)));
      return json({ fixes: all.slice(0, 60) });
    }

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
