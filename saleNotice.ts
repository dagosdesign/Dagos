/* A Telegram message to the team when money moves: a new sale, a renewal, a cancelled renewal,
   a refund or a failed payment. TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID on the server; without
   them nothing is sent. No customer name or e-mail goes to Telegram: those are in /admin.
   A failure here never reaches the purchase itself. */

const env = (name: string) => (process.env[name] || "").trim().replace(/^["']|["']$/g, "");
const token = () => env("TELEGRAM_BOT_TOKEN");
const chatId = () => env("TELEGRAM_CHAT_ID");

export interface RcEvent {
  id?: string;
  type?: string;
  store?: string;
  environment?: string;
  period_type?: string;
  product_id?: string;
  cancel_reason?: string;
  is_trial_conversion?: boolean;
  price_in_purchased_currency?: number | null;
  currency?: string | null;
  event_timestamp_ms?: number;
  expiration_at_ms?: number | null;
}

const STORES: Record<string, string> = { APP_STORE: "App Store", MAC_APP_STORE: "App Store", PLAY_STORE: "Google Play" };

function titleOf(e: RcEvent): string | null {
  switch (e.type) {
    case "INITIAL_PURCHASE":
      return e.period_type === "TRIAL" ? "🎁 Ücretsiz deneme başladı" : "🎉 Yeni Premium satışı";
    case "NON_RENEWING_PURCHASE":
      return "🎉 Yeni Premium satışı";
    case "RENEWAL":
      return e.is_trial_conversion ? "🎉 Deneme satışa döndü" : "🔄 Abonelik yenilendi";
    case "CANCELLATION":
      if (e.cancel_reason === "CUSTOMER_SUPPORT") return "↩️ İade yapıldı";
      if (e.cancel_reason === "BILLING_ERROR") return null; // BILLING_ISSUE tells it
      return "⚠️ Otomatik yenileme iptal edildi";
    case "UNCANCELLATION":
      return "✅ Otomatik yenileme yeniden açıldı";
    case "BILLING_ISSUE":
      return "💳 Yenileme ödemesi alınamadı";
    default:
      return null;
  }
}

const when = (ms: number, withTime: boolean) =>
  new Intl.DateTimeFormat("tr-TR", { timeZone: "Europe/Istanbul", dateStyle: "long", ...(withTime ? { timeStyle: "short" } : {}) }).format(ms);

/* The message for an event, or null when it is not worth one. */
export function saleMessage(e: RcEvent): string | null {
  if (e.type === "TEST") return "✅ Lexistencehub satış bildirimleri çalışıyor.";
  const title = titleOf(e);
  if (!title) return null;
  const lines = [(e.environment === "SANDBOX" ? "🧪 TEST · " : "") + title, STORES[e.store ?? ""] ?? e.store ?? "Mağaza bilinmiyor"];
  const price = e.price_in_purchased_currency;
  if (typeof price === "number" && price !== 0 && e.currency) lines.push(`Tutar: ${Math.abs(price).toFixed(2).replace(".", ",")} ${e.currency}`);
  lines.push(when(e.event_timestamp_ms ?? Date.now(), true));
  if (e.type === "CANCELLATION" && e.cancel_reason !== "CUSTOMER_SUPPORT" && e.expiration_at_ms) {
    lines.push(`Premium şu tarihe kadar açık: ${when(e.expiration_at_ms, false)}`);
  }
  return lines.join("\n");
}

async function telegram(method: string, body: object): Promise<any> {
  const r = await fetch(`https://api.telegram.org/bot${token()}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const answer = (await r.json().catch(() => ({}))) as any;
  if (!r.ok) throw new Error(`telegram_${r.status} ${answer.description ?? ""}`);
  return answer.result;
}

// RevenueCat repeats a webhook that was not answered with 200; the same event is told once.
const told = new Set<string>();

export async function notifySale(e: RcEvent): Promise<void> {
  if (!token() || !chatId()) return;
  try {
    const text = saleMessage(e);
    if (!text || (e.id && told.has(e.id))) return;
    if (e.id) {
      told.add(e.id);
      if (told.size > 500) told.delete(told.values().next().value as string);
    }
    try {
      await telegram("sendMessage", { chat_id: chatId(), text });
    } catch (err) {
      if (e.id) told.delete(e.id);
      throw err;
    }
  } catch (err: any) {
    console.error("Sale notice error:", err?.message || err);
  }
}

/* Setup help: with the token set but no chat yet, the log names the chats that wrote to the bot. */
export async function logTelegramChats(): Promise<void> {
  if (!token() || chatId()) return;
  try {
    const updates = (await telegram("getUpdates", {})) as any[];
    const chats = new Map(updates.map(u => u.message?.chat).filter(Boolean).map((c: any) => [c.id, c.first_name ?? c.title ?? ""]));
    if (!chats.size) console.log("Telegram: no message yet. Write to the bot, then restart the server.");
    for (const [id, name] of chats) console.log(`Telegram: TELEGRAM_CHAT_ID=${id} (${name})`);
  } catch (err: any) {
    console.error("Telegram setup error:", err?.message || err);
  }
}
