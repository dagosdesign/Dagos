import type { Express, NextFunction, Request, Response } from "express";
import { createClient, type User } from "@supabase/supabase-js";
import { admin, callerOf, clientIp } from "./authGuard";
import { recentTickets } from "./supportApi";
import { billingConfigured, readSubscriber, type RcSubscription } from "./billing";

/* THE TEAM'S PANEL: /admin

   One read-only page for the team: who signed up, who bought Premium (App Store / Google
   Play, also the ended ones), and the Help & Support messages - split by Apple and Google.
   Purchases are read from RevenueCat, because the entitlements table only knows the plan
   of today: not when it was bought, whether it renews, or that it was a test purchase.

   Who may open it: the addresses in ADMIN_EMAILS (comma separated, Render environment).
   They sign in with their Lexistencehub account, by Google or by e-mail + password; the
   server checks the sign-in with Supabase and the address against the list. The service key never
   leaves the server, and the panel cannot change anything. */

const adminEmails = () =>
  (process.env.ADMIN_EMAILS || "")
    .split(",")
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);

const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || "";
const signInKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || "";

/* A few sign-in attempts per minute per address: the password is checked by Supabase,
   this only slows down guessing. */
const attempts = new Map<string, number[]>();
function tooMany(ip: string): boolean {
  const now = Date.now();
  const list = (attempts.get(ip) ?? []).filter(t => now - t < 60_000);
  list.push(now);
  attempts.set(ip, list);
  if (attempts.size > 5000) attempts.clear();
  return list.length > 8;
}

/* Staying signed in. A sign-in is good for an hour; what renews it (Supabase's refresh token)
   is kept in a cookie the page itself cannot read, sent only to /api/admin. Every renewal
   replaces it, so the 30 days count from the last visit. */
const COOKIE = "lex_admin";
const cookieOptions = (req: Request) => ({ httpOnly: true, secure: req.secure, sameSite: "strict" as const, path: "/api/admin" });

function keepSignedIn(req: Request, res: Response, refreshToken: string | undefined) {
  res.setHeader("Cache-Control", "no-store");
  if (refreshToken) res.cookie(COOKIE, refreshToken, { ...cookieOptions(req), maxAge: 30 * 86_400_000 });
}

function refreshTokenOf(req: Request): string {
  const part = (req.headers.cookie ?? "").split(";").map(s => s.trim()).find(s => s.startsWith(COOKIE + "="));
  try {
    return part ? decodeURIComponent(part.slice(COOKIE.length + 1)) : "";
  } catch {
    return "";
  }
}

interface AuthSession { access_token?: string; refresh_token?: string; expires_at?: number; expires_in?: number; user?: User }
const endOf = (s: AuthSession) => s.expires_at ?? Math.floor(Date.now() / 1000) + (s.expires_in ?? 3600);

async function askSupabase(grant: "pkce" | "refresh_token", body: object): Promise<{ status: number; session: AuthSession }> {
  const r = await fetch(new URL("/auth/v1/token?grant_type=" + grant, supabaseUrl), {
    method: "POST",
    headers: { apikey: signInKey, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  return { status: r.status, session: (await r.json().catch(() => ({}))) as AuthSession };
}

type Platform = "ios" | "android" | "web" | null;

function platformOfUser(u: User): { platform: Platform; guessed: boolean } {
  const recorded = (u.user_metadata as { platform?: string } | undefined)?.platform;
  if (recorded === "ios" || recorded === "android" || recorded === "web") return { platform: recorded, guessed: false };
  // Sign in with Apple is offered only in the iPhone app.
  const providers: string[] = (u.app_metadata as { providers?: string[] } | undefined)?.providers ?? [];
  if (providers.includes("apple")) return { platform: "ios", guessed: true };
  return { platform: null, guessed: false };
}

/* The name from Apple / Google or the sign-up form: the only way to recognise someone who
   chose Apple's "Hide My Email" (their address is a random @privaterelay.appleid.com). */
function nameOf(u: User | undefined): string {
  const m = (u?.user_metadata ?? {}) as { full_name?: string; name?: string };
  return String(m.full_name || m.name || "").trim().slice(0, 60);
}

/* ---- purchases ---- */
type PurchaseStatus = "active" | "trial" | "cancelled" | "billing" | "ended" | "refunded" | "unknown";
interface Purchase {
  userId: string;
  email: string;
  name: string;
  platform: Platform;
  product: string;
  status: PurchaseStatus;
  open: boolean; // Premium is on right now
  test: boolean | null; // null: not known (RevenueCat did not answer)
  boughtAt: string | null;
  paidAt: string | null;
  expiresAt: string | null;
  price: string | null;
}

const STORE_PLATFORM: Record<string, Platform> = { app_store: "ios", mac_app_store: "ios", play_store: "android" };

function statusOf(s: RcSubscription, now: number): { status: PurchaseStatus; open: boolean } {
  if (s.refunded_at) return { status: "refunded", open: false };
  const ends = [s.expires_date, s.grace_period_expires_date].filter(Boolean).map(d => Date.parse(d as string));
  if (ends.length && Math.max(...ends) <= now) return { status: "ended", open: false };
  if (s.billing_issues_detected_at) return { status: "billing", open: true };
  if (s.unsubscribe_detected_at) return { status: "cancelled", open: true };
  return { status: s.period_type === "trial" ? "trial" : "active", open: true };
}

const MAX_BUYERS = 400; // newest first; one RevenueCat request each
const SUBS_TTL = 60_000;
const subsCache = new Map<string, { subs: Record<string, RcSubscription>; at: number }>();

async function subscriptionsOf(userId: string): Promise<Record<string, RcSubscription>> {
  const hit = subsCache.get(userId);
  if (hit && Date.now() - hit.at < SUBS_TTL) return hit.subs;
  const subs = (await readSubscriber(userId))?.subscriptions ?? {};
  if (subsCache.size > 2000) subsCache.clear();
  subsCache.set(userId, { subs, at: Date.now() });
  return subs;
}

interface PlanRow {
  user_id: string;
  plan: string;
  expires_at: string | null;
  source: string;
  updated_at: string;
}

async function purchasesOf(rows: PlanRow[], userOf: Map<string, User>): Promise<{ purchases: Purchase[]; missing: number }> {
  const now = Date.now();
  const list = rows.slice(0, MAX_BUYERS);
  const purchases: Purchase[] = [];
  let missing = rows.length - list.length;
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const row = list[next++];
      const who = { userId: row.user_id, email: userOf.get(row.user_id)?.email ?? "", name: nameOf(userOf.get(row.user_id)) };
      try {
        for (const [product, s] of Object.entries(await subscriptionsOf(row.user_id))) {
          const platform = STORE_PLATFORM[s.store ?? ""];
          if (!platform) continue; // granted by hand in RevenueCat: not a purchase
          purchases.push({
            ...who,
            platform,
            product,
            ...statusOf(s, now),
            test: Boolean(s.is_sandbox),
            boughtAt: s.original_purchase_date ?? s.purchase_date ?? null,
            paidAt: s.purchase_date ?? null,
            expiresAt: s.expires_date ?? null,
            price: typeof s.price?.amount === "number" && s.price.amount > 0 ? `${s.price.amount.toFixed(2)} ${s.price.currency ?? ""}`.trim() : null,
          });
        }
      } catch (err: any) {
        // Still listed, with the little the plan row knows.
        if (billingConfigured()) console.error("Admin purchases error:", err?.message || err);
        missing++;
        const platform = STORE_PLATFORM[row.source];
        if (!platform) continue;
        const open = row.plan === "premium" && (!row.expires_at || Date.parse(row.expires_at) > now);
        purchases.push({ ...who, platform, product: "", status: open ? "unknown" : "ended", open, test: null, boughtAt: null, paidAt: null, expiresAt: row.expires_at, price: null });
      }
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  return { purchases, missing };
}

function platformOfAgent(agent: string | undefined): Platform {
  if (!agent) return null;
  if (/iPhone|iPad|iPod/i.test(agent)) return "ios";
  if (/Android/i.test(agent)) return "android";
  return "web";
}

async function allUsers(): Promise<User[]> {
  const users: User[] = [];
  for (let page = 1; page <= 50; page++) {
    const { data, error } = await admin!.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw new Error(error.message);
    users.push(...data.users);
    if (data.users.length < 1000) break;
  }
  return users;
}

async function onlyTeam(req: Request, res: Response, next: NextFunction) {
  if (!admin) return res.status(503).json({ message: "Supabase bu sunucuda ayarlı değil." });
  const caller = await callerOf(req);
  if (!caller) return res.status(401).json({ message: "Lütfen giriş yap." });
  if (!caller.email || !adminEmails().includes(caller.email.toLowerCase())) {
    return res.status(403).json({ message: "Bu hesabın panele erişimi yok." });
  }
  next();
}

export function registerAdminPanel(app: Express) {
  app.get("/admin", (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    res.type("html").send(PAGE);
  });

  app.post("/api/admin/login", async (req: Request, res: Response) => {
    if (!supabaseUrl || !signInKey) return res.status(503).json({ message: "Supabase bu sunucuda ayarlı değil." });
    if (tooMany(clientIp(req))) return res.status(429).json({ message: "Çok fazla deneme. Bir dakika bekle." });
    const email = String(req.body?.email ?? "").trim().toLowerCase();
    const password = String(req.body?.password ?? "");
    if (!email || !password || email.length > 120 || password.length > 200) {
      return res.status(400).json({ message: "E-posta ve şifreni yaz." });
    }
    // A client of its own for each sign-in, so no session is ever kept on the server.
    const client = createClient(supabaseUrl, signInKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    if (error || !data.session) return res.status(401).json({ message: "E-posta veya şifre yanlış." });
    if (!adminEmails().includes(email)) {
      void client.auth.signOut();
      return res.status(403).json({ message: "Bu hesabın panele erişimi yok." });
    }
    keepSignedIn(req, res, data.session.refresh_token);
    res.json({ token: data.session.access_token, expiresAt: data.session.expires_at, email });
  });

  /* Google, in two steps (PKCE): the page keeps a random verifier and sends its hash here;
     Google comes back to /admin with a code that is worth nothing without that verifier. */
  app.get("/api/admin/google", (req: Request, res: Response) => {
    const challenge = String(req.query.challenge ?? "");
    if (!supabaseUrl || !/^[\w-]{43}$/.test(challenge)) return res.redirect("/admin?error=start");
    const to = new URL("/auth/v1/authorize", supabaseUrl);
    to.search = new URLSearchParams({
      provider: "google",
      redirect_to: `${req.protocol}://${req.get("host")}/admin`,
      code_challenge: challenge,
      code_challenge_method: "s256",
      prompt: "select_account",
    }).toString();
    res.setHeader("Cache-Control", "no-store");
    res.redirect(to.toString());
  });

  app.post("/api/admin/google", async (req: Request, res: Response) => {
    if (!supabaseUrl || !signInKey) return res.status(503).json({ message: "Supabase bu sunucuda ayarlı değil." });
    if (tooMany(clientIp(req))) return res.status(429).json({ message: "Çok fazla deneme. Bir dakika bekle." });
    const code = String(req.body?.code ?? "");
    const verifier = String(req.body?.verifier ?? "");
    if (!code || !verifier || code.length > 200 || verifier.length > 200) return res.status(400).json({ message: "Google girişi tamamlanmadı. Tekrar dene." });
    try {
      const { status, session } = await askSupabase("pkce", { auth_code: code, code_verifier: verifier });
      const email = session.user?.email?.toLowerCase();
      if (status !== 200 || !session.access_token || !email) return res.status(401).json({ message: "Google girişi tamamlanmadı. Tekrar dene." });
      if (!adminEmails().includes(email)) return res.status(403).json({ message: `${email} adresinin panele erişimi yok.` });
      keepSignedIn(req, res, session.refresh_token);
      res.json({ token: session.access_token, expiresAt: endOf(session), email });
    } catch (err: any) {
      console.error("Admin Google sign-in error:", err?.message || err);
      res.status(502).json({ message: "Google girişi tamamlanmadı. Tekrar dene." });
    }
  });

  app.post("/api/admin/refresh", async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const refreshToken = refreshTokenOf(req);
    if (!refreshToken) return res.status(401).json({ message: "" });
    if (!supabaseUrl || !signInKey) return res.status(503).json({ message: "Supabase bu sunucuda ayarlı değil." });
    try {
      const { status, session } = await askSupabase("refresh_token", { refresh_token: refreshToken });
      // Busy or down is not "signed out": the cookie stays for the next try.
      if (status === 429 || status >= 500) return res.status(502).json({ message: "Sunucuya ulaşılamadı. Sayfayı yenile." });
      const email = session.user?.email?.toLowerCase();
      if (status !== 200 || !session.access_token || !email) {
        res.clearCookie(COOKIE, cookieOptions(req));
        return res.status(401).json({ message: "Oturum sona erdi, yeniden giriş yap." });
      }
      if (!adminEmails().includes(email)) {
        res.clearCookie(COOKIE, cookieOptions(req));
        return res.status(403).json({ message: "Bu hesabın panele erişimi yok." });
      }
      keepSignedIn(req, res, session.refresh_token);
      res.json({ token: session.access_token, expiresAt: endOf(session), email });
    } catch (err: any) {
      console.error("Admin refresh error:", err?.message || err);
      res.status(502).json({ message: "Sunucuya ulaşılamadı. Sayfayı yenile." });
    }
  });

  // Ends this browser's sign-in only; the same account stays signed in on the phone.
  app.post("/api/admin/logout", async (req: Request, res: Response) => {
    const refreshToken = refreshTokenOf(req);
    res.clearCookie(COOKIE, cookieOptions(req));
    if (refreshToken && supabaseUrl && signInKey) {
      try {
        const { session } = await askSupabase("refresh_token", { refresh_token: refreshToken });
        if (session.access_token) {
          await fetch(new URL("/auth/v1/logout?scope=local", supabaseUrl), {
            method: "POST",
            headers: { apikey: signInKey, Authorization: "Bearer " + session.access_token },
            signal: AbortSignal.timeout(10_000),
          });
        }
      } catch (err: any) {
        console.error("Admin sign-out error:", err?.message || err);
      }
    }
    res.json({ ok: true });
  });

  app.get("/api/admin/overview", onlyTeam, async (_req: Request, res: Response) => {
    try {
      const [users, ents, support] = await Promise.all([
        allUsers(),
        admin!.from("entitlements").select("user_id,plan,expires_at,source,updated_at").order("updated_at", { ascending: false }),
        admin!.from("support_messages").select("ref,topic,email,message,context,created_at").order("created_at", { ascending: false }).limit(200),
      ]);
      if (ents.error) throw new Error(ents.error.message);

      const userOf = new Map(users.map(u => [u.id, u]));
      const now = Date.now();

      const rows = (ents.data ?? []) as PlanRow[];
      const byHand = rows.filter(e => e.plan === "premium" && e.source === "manual");
      const { purchases, missing } = await purchasesOf(rows.filter(e => !byHand.includes(e)), userOf);

      const manual = byHand.map(e => ({
        email: userOf.get(e.user_id)?.email ?? "",
        name: nameOf(userOf.get(e.user_id)),
        expiresAt: e.expires_at,
        active: !e.expires_at || Date.parse(e.expires_at) > now,
        updatedAt: e.updated_at,
      }));

      const handIds = new Set(byHand.filter(e => !e.expires_at || Date.parse(e.expires_at) > now).map(e => e.user_id));
      const bought = new Map<string, Purchase[]>();
      for (const p of purchases) bought.set(p.userId, [...(bought.get(p.userId) ?? []), p]);

      const people = users.map(u => {
        let { platform, guessed } = platformOfUser(u);
        const own = bought.get(u.id) ?? [];
        // Nothing noted, but the account bought in a store: then that is its device.
        if ((!platform || guessed) && own.length) {
          platform = own[0].platform;
          guessed = false;
        }
        const providers: string[] = (u.app_metadata as { providers?: string[] } | undefined)?.providers ?? [];
        const open = own.find(p => p.open && p.test === false) ?? own.find(p => p.open);
        return {
          email: u.email ?? "",
          name: nameOf(u),
          createdAt: u.created_at,
          lastSignInAt: u.last_sign_in_at ?? null,
          confirmed: Boolean(u.email_confirmed_at),
          method: providers.join(", ") || "email",
          platform,
          guessed,
          plan: open ? (open.test ? "test" : "premium") : handIds.has(u.id) ? "manual" : own.some(p => p.test === false) ? "past" : "free",
        };
      });

      // Messages: the table, plus any still only in this server's memory.
      const stored = (support.data ?? []).map(m => ({
        ref: m.ref as string,
        topic: m.topic as string,
        email: m.email as string,
        message: m.message as string,
        at: m.created_at as string,
        platform: platformOfAgent((m.context as Record<string, string> | null)?.device),
        context: (m.context ?? {}) as Record<string, string>,
      }));
      const known = new Set(stored.map(m => m.ref));
      const memory = recentTickets()
        .filter(t => !known.has(t.ref))
        .map(t => ({
          ref: t.ref,
          topic: t.topic,
          email: t.email,
          message: t.message,
          at: new Date(t.at).toISOString(),
          platform: platformOfAgent(t.context.device),
          context: t.context,
        }));
      const messages = [...stored, ...memory].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 200);

      res.json({ generatedAt: new Date().toISOString(), people, purchases: purchases.map(({ userId: _id, ...p }) => p), manual, missing, messages });
    } catch (err: any) {
      console.error("Admin overview error:", err?.message || err);
      res.status(500).json({ message: "Veriler yüklenemedi." });
    }
  });
}

/* ---------------------------------------------------------------------------------- */

const PAGE = `<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="theme-color" content="#050505">
<title>Panel · Lexistencehub</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@500;600&family=Inter:wght@400;500;600&family=JetBrains+Mono:wght@400&display=swap" rel="stylesheet">
<style>
  :root { color-scheme: dark; --gold: #F5B82E; --line: #262626; --card: #0B0B0B; --muted: #A5A5A5; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #050505; color: #fff; font: 14px/1.5 Inter, -apple-system, "Segoe UI", Roboto, sans-serif; }
  .wrap { max-width: 1240px; margin: 0 auto; padding: 24px 18px 64px; }
  header { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding-bottom: 18px; border-bottom: 1px solid var(--line); }
  .brand { font: 600 26px/1 "Cormorant Garamond", Georgia, serif; letter-spacing: .01em; }
  .brand b { color: var(--gold); font-weight: 600; }
  .brand small { font: 500 12px Inter, sans-serif; color: var(--muted); margin-left: 10px; letter-spacing: .08em; text-transform: uppercase; }
  .right { display: flex; align-items: center; gap: 10px; color: var(--muted); font-size: 12px; }
  button { font: inherit; cursor: pointer; border-radius: 12px; }
  .ghost { background: transparent; color: #fff; border: 1px solid var(--line); padding: 8px 14px; }
  .ghost:hover { border-color: var(--gold); }
  .gold { background: var(--gold); color: #0B0B0B; border: 0; padding: 12px 18px; font-weight: 600; width: 100%; }
  .tabs { display: inline-flex; gap: 4px; background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 4px; margin: 22px 0 18px; }
  .tabs button { background: transparent; border: 0; color: var(--muted); padding: 8px 18px; border-radius: 10px; font-weight: 500; }
  .tabs button.on { background: var(--gold); color: #0B0B0B; }
  .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; }
  .stat { background: var(--card); border: 1px solid var(--line); border-radius: 18px; padding: 16px 18px; }
  button.stat { display: flex; flex-direction: column; align-items: flex-start; color: inherit; text-align: left; border-radius: 18px; }
  button.stat:hover, button.stat:focus-visible { border-color: var(--gold); outline: none; }
  button.stat.on { border-color: var(--gold); background: #14100A; }
  .chip { background: #14100A; color: var(--gold); border: 1px solid #5a4512; border-radius: 999px; padding: 4px 12px; font: 500 12px Inter, sans-serif; margin: 0 0 10px; }
  section { scroll-margin-top: 16px; }
  .stat .n { font: 600 34px/1.1 "Cormorant Garamond", Georgia, serif; color: var(--gold); }
  .stat .l { color: var(--muted); font-size: 12px; margin-top: 4px; }
  .stat .s { color: #6F6F6F; font-size: 11px; margin-top: 2px; }
  section { margin-top: 30px; }
  h2 { font: 600 22px "Cormorant Garamond", Georgia, serif; margin: 0 0 10px; display: flex; align-items: baseline; gap: 10px; }
  h2 span { font: 400 12px Inter, sans-serif; color: var(--muted); }
  .box { background: var(--card); border: 1px solid var(--line); border-radius: 18px; overflow: auto; }
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; padding: 10px 14px; border-bottom: 1px solid #171717; white-space: nowrap; }
  th { color: var(--muted); font-weight: 500; font-size: 11px; text-transform: uppercase; letter-spacing: .06em; }
  tr:last-child td { border-bottom: 0; }
  td.wrapok { white-space: normal; min-width: 260px; }
  .mono { font-family: "JetBrains Mono", ui-monospace, monospace; font-size: 12px; }
  .tag { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; border: 1px solid var(--line); color: var(--muted); }
  .tag.ios { color: #fff; border-color: #3a3a3a; }
  .tag.android { color: #9BE29B; border-color: #2c4a2c; }
  .tag.accent { color: var(--gold); border-color: #5a4512; }
  .tag.test { color: #8FB8E8; border-color: #26384d; }
  .tag.warn { color: #F0A35E; border-color: #55371a; }
  .tag.off { color: #E57373; border-color: #4a2525; }
  .muted { color: var(--muted); }
  .small { font-size: 12px; }
  .note { color: #F0A35E; font-size: 12px; margin: 10px 2px 0; }
  #compare td + td, #compare th + th { text-align: right; font-variant-numeric: tabular-nums; }
  .chart { display: flex; align-items: flex-end; gap: 3px; height: 90px; padding: 14px; }
  .chart div { flex: 1; background: var(--gold); opacity: .85; border-radius: 3px 3px 0 0; min-height: 2px; position: relative; }
  .chart div:hover { opacity: 1; }
  .more { display: block; margin: 10px auto 0; }
  .login { max-width: 380px; margin: 12vh auto 0; background: var(--card); border: 1px solid var(--line); border-radius: 24px; padding: 28px; }
  .login h1 { font: 600 30px "Cormorant Garamond", Georgia, serif; margin: 0 0 4px; }
  .login label { display: block; color: var(--muted); font-size: 12px; margin: 16px 0 6px; }
  .login input { width: 100%; background: #101010; color: #fff; border: 1px solid var(--line); border-radius: 12px; padding: 11px 14px; font: inherit; }
  .login input:focus { outline: none; border-color: var(--gold); }
  .login .gold { margin-top: 20px; }
  .google { width: 100%; margin-top: 22px; display: flex; align-items: center; justify-content: center; gap: 10px; background: #fff; color: #1F1F1F; border: 0; padding: 12px 18px; font-weight: 600; }
  .google:disabled { opacity: .6; cursor: default; }
  .or { display: flex; align-items: center; gap: 12px; color: var(--muted); font-size: 12px; margin-top: 18px; }
  .or::before, .or::after { content: ""; flex: 1; border-top: 1px solid var(--line); }
  .err { color: #E57373; font-size: 13px; min-height: 18px; margin-top: 12px; }
  details summary { cursor: pointer; color: var(--muted); font-size: 12px; }
  .hidden { display: none; }
</style>
</head>
<body>
<div id="login" class="login hidden">
  <h1>Lexistence<span style="color:var(--gold)">hub</span></h1>
  <div class="muted">Yönetim paneli</div>
  <button class="google" type="button" id="google"><svg viewBox="0 0 48 48" width="18" height="18" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" /><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" /><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" /><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" /></svg>Google ile giriş yap</button>
  <div class="err" id="err" role="alert"></div>
  <div class="or">veya e-posta ile</div>
  <form id="form">
    <label for="email">E-posta</label>
    <input id="email" type="email" autocomplete="username" required>
    <label for="password">Şifre</label>
    <input id="password" type="password" autocomplete="current-password" required>
    <button class="gold" type="submit" id="go">Giriş yap</button>
  </form>
</div>

<div id="app" class="wrap hidden">
  <header>
    <div class="brand">Lexistence<b>hub</b><small>Panel</small></div>
    <div class="right"><span id="who"></span><span id="when"></span>
      <button class="ghost" id="reload">Yenile</button><button class="ghost" id="out">Çıkış</button></div>
  </header>
  <div class="tabs" id="tabs">
    <button data-p="all" class="on">Tümü</button><button data-p="ios">Apple</button><button data-p="android">Google</button>
  </div>
  <div class="stats" id="stats"></div>
  <section id="compareBox"><h2>Apple ve Google</h2><div class="box"><table id="compare"></table></div></section>
  <section id="buysBox"><h2>Satın alanlar <span id="buyNote"></span></h2><button class="chip hidden" type="button" id="buyChip"></button><div class="box"><table id="buys"></table></div><p class="note hidden" id="buyWarn"></p></section>
  <section id="manualBox"><h2>Elle verilen Premium <span>satın alma değil</span></h2><div class="box"><table id="manual"></table></div></section>
  <section id="peopleBox"><h2>Son kaydolanlar <span id="peopleNote"></span></h2><button class="chip hidden" type="button" id="peopleChip"></button><div class="box"><table id="people"></table></div>
    <button class="ghost more" id="morePeople">Daha fazla göster</button></section>
  <section><h2>Son 30 gün kayıt <span id="chartNote"></span></h2><div class="box"><div class="chart" id="chart"></div></div></section>
  <section id="msgsBox"><h2>Destek mesajları <span id="msgNote"></span></h2><div class="box"><table id="msgs"></table></div></section>
</div>

<script>
(() => {
  const $ = id => document.getElementById(id);
  const KEY = 'lex_admin_session';
  let data = null, tab = 'all', peopleShown = 50, view = null;

  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = iso => iso ? new Date(iso).toLocaleString('tr-TR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
  const day = iso => iso ? new Date(iso).toLocaleDateString('tr-TR', { day: '2-digit', month: '2-digit', year: 'numeric' }) : '—';
  const plat = (p, guessed) => p === 'ios' ? '<span class="tag ios">Apple' + (guessed ? ' · tahmini' : '') + '</span>'
    : p === 'android' ? '<span class="tag android">Google</span>' : p === 'web' ? '<span class="tag">Web</span>' : '<span class="tag">?</span>';
  const STATUS = { active: ['accent', 'Aktif'], trial: ['accent', 'Deneme süresi'], cancelled: ['warn', 'İptal etti, süresi sürüyor'], billing: ['warn', 'Ödeme alınamadı'],
    ended: ['off', 'Bitti'], refunded: ['off', 'İade edildi'], unknown: ['accent', 'Premium açık'] };
  const PLAN = { premium: ['accent', 'Premium'], test: ['test', 'Test'], manual: ['accent', 'Elle verildi'], past: ['off', 'Eski üye'] };
  const tag = ([cls, text]) => '<span class="tag ' + cls + '">' + text + '</span>';
  const kind = t => t === null ? '<span class="tag">?</span>' : t ? tag(['test', 'Test']) : tag(['accent', 'Gerçek']);
  const product = id => /year|annual/i.test(id) ? 'Yıllık' : /month/i.test(id) ? 'Aylık' : esc(id) || '—';
  const who = p => {
    if (!p.email) return '<span class="muted">silinmiş hesap</span>';
    const hidden = /@privaterelay[.]appleid[.]com$/i.test(p.email);
    return (p.name ? esc(p.name) : hidden ? '<span class="muted">Adı yok</span>' : '') + (hidden ? ' <span class="tag">Apple · gizli e-posta</span>' : '') +
      (p.name || hidden ? '<div class="muted small">' + esc(p.email) + '</div>' : esc(p.email));
  };
  const pick = list => tab === 'all' ? list : list.filter(x => x.platform === tab);

  // The cards at the top open their list, narrowed to what the card counts.
  const VIEWS = {
    people: { box: 'peopleBox' },
    week: { box: 'peopleBox', list: 'people', label: 'Son 7 gün', keep: p => Date.now() - new Date(p.createdAt).getTime() < 7 * 86400000 },
    buyers: { box: 'buysBox', list: 'buys', label: 'Yalnızca gerçek satın almalar', keep: p => p.test === false },
    active: { box: 'buysBox', list: 'buys', label: 'Yalnızca aktif aboneler', keep: p => p.test === false && p.open },
    messages: { box: 'msgsBox' },
  };
  const narrow = (name, list) => view && VIEWS[view].list === name ? list.filter(VIEWS[view].keep) : list;
  function chip(id, name) {
    const on = view && VIEWS[view].list === name;
    $(id).classList.toggle('hidden', !on);
    if (on) $(id).textContent = VIEWS[view].label + ' · Tümünü göster ✕';
  }

  function session() { try { const s = JSON.parse(sessionStorage.getItem(KEY) || 'null'); return s && s.expiresAt * 1000 > Date.now() + 30000 ? s : null; } catch { return null; } }
  function show(which) { $('login').classList.toggle('hidden', which !== 'login'); $('app').classList.toggle('hidden', which !== 'app'); }

  // The hour is over, or this is a new tab: the cookie renews the sign-in.
  async function renew() {
    sessionStorage.removeItem(KEY);
    const r = await fetch('/api/admin/refresh', { method: 'POST' }).catch(() => null);
    const body = r ? await r.json().catch(() => ({})) : {};
    if (r && r.ok) { sessionStorage.setItem(KEY, JSON.stringify(body)); return body; }
    $('err').textContent = r ? body.message || '' : 'Sunucuya ulaşılamadı. Sayfayı yenile.';
    return null;
  }

  async function load() {
    let s = session();
    const fresh = !s;
    if (!s) s = await renew();
    if (!s) return show('login');
    $('err').textContent = '';
    $('when').textContent = 'Yükleniyor…';
    const ask = () => fetch('/api/admin/overview', { headers: { Authorization: 'Bearer ' + s.token } });
    let r = await ask();
    if (r.status === 401 && !fresh) {
      s = await renew();
      if (!s) return show('login');
      r = await ask();
    }
    const body = await r.json().catch(() => ({}));
    if (r.status === 401 || r.status === 403) { sessionStorage.removeItem(KEY); $('err').textContent = body.message || ''; return show('login'); }
    if (!r.ok) { $('when').textContent = body.message || 'Hata'; return; }
    data = body;
    $('who').textContent = s.email;
    $('when').textContent = 'Güncellendi: ' + fmt(body.generatedAt);
    show('app');
    render();
  }

  function render() {
    if (!data) return;
    const now = Date.now(), D = 86400000;
    const people = pick(data.people).slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    // Real purchases first, then the newest.
    const buys = pick(data.purchases).slice().sort((a, b) => (a.test === true) - (b.test === true) || (b.paidAt || '').localeCompare(a.paidAt || ''));
    const msgs = pick(data.messages);
    const since = days => people.filter(p => now - new Date(p.createdAt).getTime() < days * D).length;
    const real = buys.filter(p => p.test === false), tests = buys.filter(p => p.test).length;
    const openReal = real.filter(p => p.open);
    const unknown = tab === 'all' ? data.people.filter(p => !p.platform).length : 0;

    $('stats').innerHTML = [
      ['people', people.length, 'Kayıtlı hesap', tab === 'all' && unknown ? unknown + ' hesabın cihazı bilinmiyor' : ''],
      ['week', since(7), 'Son 7 gün kayıt', 'son 30 gün: ' + since(30)],
      ['buyers', new Set(real.map(p => p.email)).size, 'Satın alan', tests ? 'ayrıca ' + tests + ' test satın alması' : ''],
      ['active', openReal.length, 'Aktif abone', openReal.filter(p => p.status === 'cancelled').length + ' tanesi yenilemeyi kapattı'],
      ['messages', msgs.length, 'Destek mesajı', ''],
    ].map(([v, n, l, s]) => '<button type="button" class="stat' + (v === view ? ' on' : '') + '" data-v="' + v + '" aria-pressed="' + (v === view) + '"><div class="n">' + n + '</div><div class="l">' + l + '</div>' + (s ? '<div class="s">' + esc(s) + '</div>' : '') + '</button>').join('');

    // Sign-ups per day, last 30 days
    const counts = Array.from({ length: 30 }, (_, i) => {
      const d = new Date(now - (29 - i) * D); const k = d.toISOString().slice(0, 10);
      return { k, n: people.filter(p => p.createdAt.slice(0, 10) === k).length };
    });
    const max = Math.max(1, ...counts.map(c => c.n));
    $('chart').innerHTML = counts.map(c => '<div style="height:' + Math.max(2, (c.n / max) * 100) + '%" title="' + day(c.k) + ': ' + c.n + ' kayıt"></div>').join('');
    $('chartNote').textContent = 'en yüksek: ' + max + ' / gün';

    const cols = [['ios', 'Apple'], ['android', 'Google'], [null, 'Diğer']];
    const inCol = (list, k) => list.filter(x => k ? x.platform === k : x.platform !== 'ios' && x.platform !== 'android');
    const recent = p => now - new Date(p.createdAt).getTime() < 30 * D;
    const lines = [
      ['Kayıtlı hesap', k => inCol(data.people, k).length],
      ['Son 30 gün kayıt', k => inCol(data.people, k).filter(recent).length],
      ['Satın alan', k => k ? new Set(inCol(data.purchases, k).filter(p => p.test === false).map(p => p.email)).size : '—'],
      ['Aktif abone', k => k ? inCol(data.purchases, k).filter(p => p.test === false && p.open).length : '—'],
      ['Bitti / iade', k => k ? inCol(data.purchases, k).filter(p => p.test === false && !p.open).length : '—'],
      ['Test satın alması', k => k ? inCol(data.purchases, k).filter(p => p.test).length : '—'],
    ];
    $('compareBox').classList.toggle('hidden', tab !== 'all');
    $('compare').innerHTML = '<tr><th></th>' + cols.map(c => '<th>' + c[1] + '</th>').join('') + '</tr>' +
      lines.map(([l, f]) => '<tr><td>' + l + '</td>' + cols.map(c => '<td>' + f(c[0]) + '</td>').join('') + '</tr>').join('');

    $('buyNote').textContent = real.length + ' gerçek, ' + tests + ' test' + (buys.length > real.length + tests ? ', ' + (buys.length - real.length - tests) + ' belirsiz' : '');
    const buysNow = narrow('buys', buys);
    chip('buyChip', 'buys');
    $('buys').innerHTML = '<tr><th>Kişi</th><th>Mağaza</th><th>Tür</th><th>Durum</th><th>Paket</th><th>İlk satın alma</th><th>Son ödeme</th><th>Bitiş</th><th>Tutar</th></tr>' +
      (buysNow.length ? buysNow.map(p => '<tr><td>' + who(p) + '</td><td>' + plat(p.platform) + '</td><td>' + kind(p.test) + '</td><td>' + tag(STATUS[p.status]) + '</td><td>' + product(p.product) +
        '</td><td>' + fmt(p.boughtAt) + '</td><td class="muted">' + fmt(p.paidAt) + '</td><td>' + day(p.expiresAt) + '</td><td>' + esc(p.price || '—') + '</td></tr>').join('')
        : '<tr><td colspan="9" class="muted">' + (buys.length ? 'Bu listede kayıt yok' : 'Henüz satın alma yok') + '</td></tr>');
    $('buyWarn').classList.toggle('hidden', !data.missing);
    $('buyWarn').textContent = data.missing + ' hesabın satın alma ayrıntısı RevenueCat’ten alınamadı; liste eksik olabilir.';

    $('manualBox').classList.toggle('hidden', tab !== 'all' || !data.manual.length);
    $('manual').innerHTML = '<tr><th>Kişi</th><th>Durum</th><th>Bitiş</th><th>Verildiği tarih</th></tr>' +
      data.manual.map(p => '<tr><td>' + who(p) + '</td><td>' + tag(p.active ? ['accent', 'Aktif'] : ['off', 'Bitti']) + '</td><td>' + (p.expiresAt ? day(p.expiresAt) : 'süresiz') + '</td><td class="muted">' + fmt(p.updatedAt) + '</td></tr>').join('');

    const peopleNow = narrow('people', people);
    chip('peopleChip', 'people');
    $('peopleNote').textContent = peopleNow.length + ' hesap';
    $('people').innerHTML = '<tr><th>Kişi</th><th>Cihaz</th><th>Üyelik</th><th>Giriş yöntemi</th><th>Kayıt</th><th>Son giriş</th><th>E-posta onayı</th></tr>' +
      (peopleNow.length ? peopleNow.slice(0, peopleShown).map(p => '<tr><td>' + who(p) + '</td><td>' + plat(p.platform, p.guessed) + '</td><td>' + (PLAN[p.plan] ? tag(PLAN[p.plan]) : '<span class="muted">Ücretsiz</span>') + '</td><td class="muted">' + esc(p.method) +
        '</td><td>' + fmt(p.createdAt) + '</td><td class="muted">' + fmt(p.lastSignInAt) + '</td><td>' + (p.confirmed ? '✓' : '<span class="muted">bekliyor</span>') + '</td></tr>').join('')
        : '<tr><td colspan="7" class="muted">Kayıt yok</td></tr>');
    $('morePeople').classList.toggle('hidden', peopleNow.length <= peopleShown);

    $('msgNote').textContent = msgs.length + ' mesaj';
    $('msgs').innerHTML = '<tr><th>Tarih</th><th>Konu</th><th>Cihaz</th><th>E-posta</th><th>Mesaj</th></tr>' +
      (msgs.length ? msgs.map(m => '<tr><td class="muted">' + fmt(m.at) + '</td><td>' + esc(m.topic) + '<div class="mono muted">' + esc(m.ref) + '</div></td><td>' + plat(m.platform) +
        '</td><td><a style="color:var(--gold)" href="mailto:' + esc(m.email) + '?subject=' + encodeURIComponent('[' + m.ref + '] Lexistencehub') + '">' + esc(m.email) + '</a></td><td class="wrapok">' + esc(m.message) +
        '<details><summary>Ayrıntılar</summary><div class="mono muted">' + Object.entries(m.context || {}).map(([k, v]) => esc(k) + ': ' + esc(v)).join('<br>') + '</div></details></td></tr>').join('')
        : '<tr><td colspan="5" class="muted">Mesaj yok</td></tr>');
  }

  const VERIFIER = 'lex_admin_verifier';
  const b64 = bytes => btoa(String.fromCharCode(...bytes)).replace(/[+]/g, '-').replace(/[/]/g, '_').replace(/=/g, '');
  $('google').addEventListener('click', async () => {
    $('google').disabled = true;
    const verifier = b64(crypto.getRandomValues(new Uint8Array(48)));
    sessionStorage.setItem(VERIFIER, verifier);
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    location.href = '/api/admin/google?challenge=' + b64(new Uint8Array(hash));
  });
  window.addEventListener('pageshow', () => { $('google').disabled = false; });

  // Back from Google: ?code=... (or ?error=...). The address is cleaned at once.
  async function start() {
    const q = new URLSearchParams(location.search), code = q.get('code'), failed = q.get('error');
    const verifier = sessionStorage.getItem(VERIFIER);
    sessionStorage.removeItem(VERIFIER);
    if (code || failed || location.hash) history.replaceState(null, '', '/admin');
    if (!code) {
      if (failed) $('err').textContent = failed === 'access_denied' ? 'Google girişi iptal edildi.' : 'Google girişi tamamlanmadı. Tekrar dene.';
      return load();
    }
    show('login');
    $('google').disabled = true; $('go').disabled = true;
    try {
      const r = await fetch('/api/admin/google', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, verifier }) });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.message || 'Google girişi tamamlanmadı. Tekrar dene.');
      sessionStorage.setItem(KEY, JSON.stringify(body));
      await load();
    } catch (err) { $('err').textContent = err.message; }
    finally { $('google').disabled = false; $('go').disabled = false; }
  }

  $('form').addEventListener('submit', async e => {
    e.preventDefault();
    $('err').textContent = ''; $('go').disabled = true; $('go').textContent = 'Giriş yapılıyor…';
    try {
      const r = await fetch('/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: $('email').value, password: $('password').value }) });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.message || 'Giriş yapılamadı');
      sessionStorage.setItem(KEY, JSON.stringify(body));
      $('password').value = '';
      await load();
    } catch (err) { $('err').textContent = err.message; }
    finally { $('go').disabled = false; $('go').textContent = 'Giriş yap'; }
  });
  $('tabs').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    tab = b.dataset.p; peopleShown = 50;
    [...$('tabs').children].forEach(x => x.classList.toggle('on', x === b));
    render();
  });
  $('stats').addEventListener('click', e => {
    const b = e.target.closest('[data-v]'); if (!b) return;
    view = b.dataset.v; peopleShown = 50;
    render();
    $(VIEWS[view].box).scrollIntoView({ block: 'start' });
  });
  for (const id of ['buyChip', 'peopleChip']) $(id).addEventListener('click', () => { view = null; render(); });
  $('morePeople').addEventListener('click', () => { peopleShown += 100; render(); });
  $('reload').addEventListener('click', load);
  $('out').addEventListener('click', () => {
    sessionStorage.removeItem(KEY); data = null; $('err').textContent = ''; show('login');
    fetch('/api/admin/logout', { method: 'POST' }).catch(() => {});
  });
  start();
})();
</script>
</body>
</html>`;
