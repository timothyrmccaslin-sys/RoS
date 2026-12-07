// Race On Stream: link a Kick account to the signed-in member.
// The browser does the Kick sign-in with PKCE and sends us the code and verifier;
// we add the client secret (which must never reach the browser), exchange the
// code, read the Kick user, and store the link and tokens.
//
// Secrets (Supabase > Edge Functions > Secrets):
//   KICK_CLIENT_ID, KICK_CLIENT_SECRET, KICK_REDIRECT_URI (the account/kick/ page URL)
import { createClient } from "jsr:@supabase/supabase-js@2";

const ORIGIN = "https://timothyrmccaslin-sys.github.io";
const cors = {
  "Access-Control-Allow-Origin": ORIGIN,
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Vary": "Origin",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Use POST." }, 405);

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: { user } } = await admin.auth.getUser(jwt);
  if (!user) return json({ error: "Sign in to Race On Stream first." }, 401);

  let body: { code?: string; verifier?: string };
  try { body = await req.json(); } catch { return json({ error: "Bad request." }, 400); }
  if (!body.code || !body.verifier) return json({ error: "Missing code or verifier." }, 400);

  const clientId = Deno.env.get("KICK_CLIENT_ID"), secret = Deno.env.get("KICK_CLIENT_SECRET");
  const redirect = Deno.env.get("KICK_REDIRECT_URI");
  if (!clientId || !secret || !redirect) return json({ error: "Kick isn't set up on the server yet." }, 500);

  const tok = await fetch("https://id.kick.com/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code", code: body.code, client_id: clientId, client_secret: secret,
      redirect_uri: redirect, code_verifier: body.verifier,
    }),
  });
  if (!tok.ok) return json({ error: `Kick refused the sign-in (${tok.status}). Try again.` }, 502);
  const t = await tok.json();

  const me = await fetch("https://api.kick.com/public/v1/users", { headers: { Authorization: `Bearer ${t.access_token}` } });
  if (!me.ok) return json({ error: `Couldn't read your Kick profile (${me.status}).` }, 502);
  const k = (await me.json())?.data?.[0];
  if (!k?.user_id) return json({ error: "Kick didn't return a user." }, 502);

  const kickId = String(k.user_id);
  const { data: taken } = await admin.from("platform_links").select("user_id")
    .eq("platform", "kick").eq("platform_user_id", kickId).maybeSingle();
  if (taken && taken.user_id !== user.id) return json({ error: "That Kick account is already connected to another member." }, 409);

  const link = await admin.from("platform_links").upsert(
    { user_id: user.id, platform: "kick", platform_user_id: kickId, username: k.name ?? null },
    { onConflict: "user_id,platform" });
  if (link.error) return json({ error: link.error.message }, 500);

  const expires = t.expires_in ? new Date(Date.now() + Number(t.expires_in) * 1000).toISOString() : null;
  const store = await admin.from("platform_tokens").upsert(
    { user_id: user.id, platform: "kick", access_token: t.access_token, refresh_token: t.refresh_token ?? null,
      scope: t.scope ?? null, expires_at: expires, updated_at: new Date().toISOString() },
    { onConflict: "user_id,platform" });
  if (store.error) return json({ error: store.error.message }, 500);

  return json({ username: k.name ?? kickId });
});
