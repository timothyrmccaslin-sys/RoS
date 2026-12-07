// Race On Stream account page: invite-only sign up, sign in, linking Twitch,
// YouTube (through Google) and Kick, and the member's one invite code.
{
  const $ = s => document.querySelector(s);
  const cfg = window.ROS_CONFIG || {};
  const PLATFORMS = [
    { key: "twitch", provider: "twitch", name: "Twitch", color: "#9b5cff" },
    { key: "youtube", provider: "google", name: "YouTube", color: "#ff3b30",
      scopes: "https://www.googleapis.com/auth/youtube.readonly" },
    { key: "kick", custom: true, name: "Kick", color: "#53fc18" },
  ];
  // Teams are off for now, so only Twitch can be linked. ?teams shows every platform.
  if (!new URLSearchParams(location.search).has("teams")) PLATFORMS.splice(1);
  const KICK_SCOPES = "user:read channel:read chat:write events:subscribe";

  const b64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  async function startKick() {
    // OAuth 2.1 with PKCE: the verifier stays in this tab; the server adds the client secret.
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
    const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
    const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
    sessionStorage.setItem("ros-kick-verifier", verifier);
    sessionStorage.setItem("ros-kick-state", state);
    const u = new URL("https://id.kick.com/oauth/authorize");
    u.search = new URLSearchParams({
      response_type: "code", client_id: cfg.kickClientId, redirect_uri: new URL("kick/", location.href).href,
      scope: KICK_SCOPES, code_challenge: challenge, code_challenge_method: "S256", state,
    });
    location.assign(u);
  }

  const notice = (text, kind = "") => {
    const n = $("#notice");
    n.textContent = text; n.className = `notice ${kind}`; n.hidden = !text;
  };
  const show = id => ["#setup", "#signed-out", "#signed-in"].forEach(s => { $(s).hidden = s !== id; });
  const busy = (form, on) => form.querySelectorAll("button").forEach(b => { b.disabled = on; });

  if (!cfg.supabaseUrl || !cfg.supabaseAnonKey || !window.supabase) {
    show("#setup");
  } else {
    const sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey);
    const here = location.origin + location.pathname;

    // Tabs
    const tabs = [["#tab-in", "#form-in"], ["#tab-up", "#form-up"]];
    const pick = i => tabs.forEach(([t, f], j) => { $(t).setAttribute("aria-selected", String(i === j)); $(f).hidden = i !== j; });
    tabs.forEach(([t], i) => $(t).addEventListener("click", () => pick(i)));
    const params = new URLSearchParams(location.search);
    if (params.get("code")) { pick(1); $("#form-up").code.value = params.get("code"); }
    if (params.get("linked") === "kick") notice(`Kick connected${params.get("as") ? ` as ${params.get("as")}` : ""}.`, "good");

    // OAuth errors come back in the URL hash or query
    const hashErr = new URLSearchParams(location.hash.slice(1)).get("error_description") || params.get("error_description");
    if (hashErr) {
      let m = hashErr;
      try { m = decodeURIComponent(m.replace(/\+/g, " ")); } catch {}
      notice(friendly(m), "bad");
    }

    function friendly(msg) {
      msg = String(msg || "");
      if (/invite only|invite code/i.test(msg)) return "That invite code is missing, wrong or already used.";
      if (/Database error saving new user/i.test(msg)) return "That invite code is missing, wrong or already used.";
      if (/Unable to exchange external code/i.test(msg)) return "The platform turned down the sign-in. Check its Client ID, Client Secret and redirect URL in Supabase.";
      if (/Invalid login credentials/i.test(msg)) return "Email or password is wrong.";
      if (/already registered|already been registered/i.test(msg)) return "There's already an account with that email. Sign in instead.";
      if (/Identity is already linked/i.test(msg)) return "That account is already connected to another Race On Stream member.";
      if (/Manual linking is disabled/i.test(msg)) return "Connecting accounts isn't switched on yet (Supabase: allow manual linking).";
      if (/provider is not enabled/i.test(msg)) return "That platform isn't switched on yet in Supabase.";
      return msg;
    }

    $("#form-in").addEventListener("submit", async e => {
      e.preventDefault();
      const f = e.target; busy(f, true); notice("");
      const { error } = await sb.auth.signInWithPassword({ email: f.email.value.trim(), password: f.password.value });
      busy(f, false);
      if (error) notice(friendly(error.message), "bad");
    });

    $("#forgot").addEventListener("click", async () => {
      const email = $("#form-in").email.value.trim();
      if (!email) return notice("Type your email above first, then press Forgot password.", "bad");
      const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: here });
      notice(error ? friendly(error.message) : "Check your email for a link to set a new password.", error ? "bad" : "good");
    });

    $("#form-up").addEventListener("submit", async e => {
      e.preventDefault();
      const f = e.target; busy(f, true); notice("");
      const { data, error } = await sb.auth.signUp({
        email: f.email.value.trim(),
        password: f.password.value,
        options: {
          emailRedirectTo: here,
          data: { invite_code: f.code.value.trim(), display_name: f.name.value.trim() },
        },
      });
      busy(f, false);
      if (error) return notice(friendly(error.message), "bad");
      if (!data.session) notice("Account created. Check your email to confirm it, then sign in.", "good");
    });

    $("#signout").addEventListener("click", () => sb.auth.signOut());

    $("#copy").addEventListener("click", async () => {
      const code = $("#code").textContent;
      const link = `${location.origin}${location.pathname}?code=${encodeURIComponent(code)}`;
      try { await navigator.clipboard.writeText(link); notice("Invite link copied.", "good"); }
      catch { notice(`Copy this invite link: ${link}`); }
    });

    async function render(session) {
      if (!session) { show("#signed-out"); return; }
      show("#signed-in");
      const user = session.user;
      const [{ data: profile }, { data: code }] = await Promise.all([
        sb.from("profiles").select("display_name").eq("id", user.id).maybeSingle(),
        sb.from("invite_codes").select("code, used_at").eq("owner", user.id).maybeSingle(),
      ]);
      $("#who").textContent = profile?.display_name || user.email;
      $("#email").textContent = user.email || "";
      $("#code").textContent = code?.code || "";
      $("#copy").hidden = !code || !!code.used_at;
      $("#code-status").textContent = !code ? "No code found for this account."
        : code.used_at ? `Used on ${new Date(code.used_at).toLocaleDateString()}. You've given out your one invite.`
        : "Not used yet. Copy sends a link that fills the code in for them.";

      const [{ data: ids }, { data: links }] = await Promise.all([
        sb.auth.getUserIdentities(),
        sb.from("platform_links").select("platform, username"),
      ]);
      const identities = ids?.identities || [];
      const list = $("#connections");
      list.replaceChildren(...PLATFORMS.map(p => {
        const link = p.custom ? (links || []).find(l => l.platform === p.key) : null;
        const id = p.custom ? (link && { identity_data: { user_name: link.username } }) : identities.find(i => i.provider === p.provider);
        const li = document.createElement("li");
        li.style.setProperty("--c", p.color);
        const sw = document.createElement("span"); sw.className = "sw";
        const nm = document.createElement("span"); nm.className = "nm"; nm.textContent = p.name;
        const st = document.createElement("span"); st.className = id ? "st on" : "st";
        const handle = id?.identity_data?.preferred_username || id?.identity_data?.user_name
          || id?.identity_data?.name || id?.identity_data?.full_name || id?.identity_data?.email;
        st.textContent = id ? `Connected${handle ? ` as ${handle}` : ""}` : "Not connected";
        nm.append(st);
        const btn = document.createElement("button");
        btn.type = "button";
        if (id) {
          btn.className = "disconnect"; btn.textContent = "Disconnect";
          btn.addEventListener("click", async () => {
            btn.disabled = true;
            const { error } = p.custom
              ? await sb.from("platform_links").delete().eq("platform", p.key).eq("user_id", user.id)
              : await sb.auth.unlinkIdentity(id);
            if (error) { btn.disabled = false; return notice(friendly(error.message), "bad"); }
            notice(`${p.name} disconnected.`, "good");
            render((await sb.auth.getSession()).data.session);
          });
        } else {
          btn.className = "connect"; btn.textContent = `Connect ${p.name}`;
          btn.addEventListener("click", async () => {
            btn.disabled = true;
            if (p.custom) {
              if (!cfg.kickClientId) { btn.disabled = false; return notice("Kick isn't set up yet: add the Kick Client ID to account/config.js.", "bad"); }
              return startKick();
            }
            const { error } = await sb.auth.linkIdentity({
              provider: p.provider, options: { redirectTo: here, ...(p.scopes ? { scopes: p.scopes } : {}) },
            });
            if (error) { btn.disabled = false; notice(friendly(error.message), "bad"); }
          });
        }
        li.append(sw, nm, btn);
        return li;
      }));
    }

    sb.auth.onAuthStateChange((event, session) => {
      if (event === "PASSWORD_RECOVERY") {
        const pw = prompt("Choose a new password (at least 8 characters)");
        if (pw) sb.auth.updateUser({ password: pw }).then(({ error }) =>
          notice(error ? friendly(error.message) : "Password updated.", error ? "bad" : "good"));
      }
      // let the auth callback finish before querying
      setTimeout(() => render(session), 0);
    });
  }
}
