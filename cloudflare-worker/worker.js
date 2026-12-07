/**
 * TravelPay AI 收據辨識安全中繼站 (Cloudflare Worker)
 * ---------------------------------------------------
 * 環境變數設定 (Cloudflare Dashboard -> Settings -> Variables and Secrets):
 *   - GEMINI_API_KEY (Secret): 您的 Gemini API Key
 */

const ALLOWED_ORIGINS = [
  'https://bang7839.github.io',
  'http://localhost:8080',
  'http://127.0.0.1:8080',
];

function corsHeaders(origin) {
  const allowed = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
  };
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const headers = corsHeaders(origin);

    // 處理瀏覽器 CORS 預檢請求
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers });
    }

    if (request.method !== 'POST') {
      return new Response(JSON.stringify({ error: 'Method not allowed' }), {
        status: 405,
        headers: { ...headers, 'Content-Type': 'application/json' },
      });
    }

    if (!env.GEMINI_API_KEY) {
      return new Response(JSON.stringify({ error: '伺服器尚未設定 GEMINI_API_KEY' }), {
        status: 500,
        headers: { ...headers, 'Content-Type': 'application/json' },
      });
    }

    try {
      const body = await request.json();
      const { imageBase64, mimeType, baseCurrency = 'TWD', today = '' } = body || {};

      if (!imageBase64) {
        return new Response(JSON.stringify({ error: '缺少收據圖片資料' }), {
          status: 400,
          headers: { ...headers, 'Content-Type': 'application/json' },
        });
      }

      const prompt = `你是一個旅遊記帳收據辨識助手。請辨識這張收據/發票圖片，並只回傳純 JSON 物件（不要加 markdown 標記或任何多餘文字），格式如下：
{
  "title": "店家名稱或主要消費內容（繁體中文簡短名稱，例如：一蘭拉麵、7-11 超商）",
  "amount": 數字（總金額，純數字不含幣別符號，若無法辨識回傳 0）,
  "currency": "幣別代碼（TWD/JPY/KRW/USD/EUR/HKD/THB/GBP 之一，若無法判斷預設 ${baseCurrency}）",
  "category": "分類（必須是以下六種之一：餐飲、交通、住宿、購物、門票、其他）",
  "date": "消費日期（YYYY-MM-DD 格式，若圖片沒有日期請填 ${today || '空字串'}）",
  "note": "簡短繁體中文品項摘要（例如外文收據可翻譯主要品項，最多 60 字）"
}`;

      const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;

      const geminiRes = await fetch(geminiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: prompt },
                {
                  inline_data: {
                    mime_type: mimeType || 'image/jpeg',
                    data: imageBase64,
                  },
                },
              ],
            },
          ],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: 'application/json',
          },
        }),
      });

      const data = await geminiRes.json();
      if (!geminiRes.ok) {
        return new Response(
          JSON.stringify({ error: data?.error?.message || 'Gemini API 呼叫失敗' }),
          { status: geminiRes.status, headers: { ...headers, 'Content-Type': 'application/json' } }
        );
      }

      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
      const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
      const parsed = JSON.parse(cleaned);

      return new Response(JSON.stringify({ ok: true, result: parsed }), {
        status: 200,
        headers: { ...headers, 'Content-Type': 'application/json' },
      });
    } catch (err) {
      return new Response(
        JSON.stringify({ error: '辨識失敗：' + (err.message || String(err)) }),
        { status: 500, headers: { ...headers, 'Content-Type': 'application/json' } }
      );
    }
  },
};
