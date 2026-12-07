// Race On Stream: store the signed-in member's Twitch stream key for the studio.
// After the member presses "Allow streaming", Twitch sends them back with a
// Twitch access token that has the channel:read:stream_key scope. The account
// page passes that token here once; we check it belongs to the Twitch account
// linked to this member, read the stream key and keep it server-side.
// No secrets to set: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are built in.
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

  let body: { provider_token?: string; provider_refresh_token?: string };
  try { body = await req.json(); } catch { return json({ error: "Bad request." }, 400); }
  const token = body.provider_token;
  if (!token) return json({ error: "Missing Twitch token." }, 400);

  // Whose token is this, which app issued it, and what may it do?
  const v = await fetch("https://id.twitch.tv/oauth2/validate", { headers: { Authorization: `OAuth ${token}` } });
  if (!v.ok) return json({ error: "Twitch didn't accept the sign-in. Press Allow streaming again." }, 401);
  const info = await v.json() as { client_id: string; login: string; user_id: string; scopes: string[]; expires_in: number };
  if (!info.scopes?.includes("channel:read:stream_key")) {
    return json({ error: "Twitch didn't grant access to the stream key. Press Allow streaming and accept it." }, 403);
  }

  // It must be the Twitch account linked to this member.
  const linked = (user.identities || []).filter(i => i.provider === "twitch")
    .map(i => String(i.identity_data?.provider_id ?? i.identity_data?.sub ?? i.id));
  if (!linked.includes(String(info.user_id))) {
    return json({ error: "That Twitch account isn't the one connected to your Race On Stream account." }, 403);
  }

  const k = await fetch(`https://api.twitch.tv/helix/streams/key?broadcaster_id=${encodeURIComponent(info.user_id)}`, {
    headers: { Authorization: `Bearer ${token}`, "Client-Id": info.client_id },
  });
  if (!k.ok) return json({ error: `Couldn't read your stream key from Twitch (${k.status}).` }, 502);
  const key = (await k.json())?.data?.[0]?.stream_key;
  if (!key) return json({ error: "Twitch didn't return a stream key." }, 502);

  const { error } = await admin.from("platform_tokens").upsert({
    user_id: user.id, platform: "twitch",
    access_token: token, refresh_token: body.provider_refresh_token ?? null,
    scope: info.scopes.join(" "), expires_at: new Date(Date.now() + info.expires_in * 1000).toISOString(),
    stream_key: key, username: info.login, platform_user_id: String(info.user_id),
    updated_at: new Date().toISOString(),
  }, { onConflict: "user_id,platform" });
  if (error) return json({ error: "Couldn't save the stream key. Has 0004_studio_stream_keys.sql been run?" }, 500);

  return json({ username: info.login });
});
