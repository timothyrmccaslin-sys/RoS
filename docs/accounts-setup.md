# Accounts setup (Supabase)

Race On Stream accounts are invite only. Each member gets exactly one invite code to give out, and each code works once. Members sign up with email and password plus a code, then connect Twitch, YouTube and Kick from the account page (`/account/`).

The site stays on GitHub Pages. Supabase (free tier) holds the logins and the invite codes.

Site address used below: `https://timothyrmccaslin-sys.github.io/RoS/` (GitHub Pages must be on for this).

## 1. Create the Supabase project

1. Sign in at https://supabase.com and create a new project (free tier is fine). Save the database password somewhere safe.
2. Open **SQL Editor**, paste the whole of `supabase/migrations/0001_accounts_and_invites.sql`, and run it.
   The last result shows **owner_invite_code**. That's your own code: use it to create your account.
3. **Authentication > Hooks**: add a **Before User Created** hook, type **Postgres**, function `public.hook_require_invite`. This gives people a clear message when their code is wrong.
   (The database also blocks bad codes on its own, so signups are safe even before this step.)
4. **Authentication > URL Configuration**:
   - Site URL: `https://timothyrmccaslin-sys.github.io/RoS/account/`
   - Redirect URLs: add `https://timothyrmccaslin-sys.github.io/RoS/account/`
5. **Authentication > Sign In / Providers**:
   - Turn on **Allow manual linking** (lets a signed-in member connect Twitch and YouTube).
   - Email: keep it on. "Confirm email" can stay on; members then confirm by email before signing in.
6. **Project Settings > API**: copy the **Project URL** and the **anon / publishable key** into `account/config.js`. Both are safe to publish; row level security protects the data.

Every provider below asks for the same **callback URL**. Supabase shows it on each provider's page; it looks like `https://<project-ref>.supabase.co/auth/v1/callback`.

## 2. Twitch

1. https://dev.twitch.tv/console/apps > **Register Your Application**.
2. OAuth Redirect URL: the Supabase callback URL. Category: Website Integration. Client type: Confidential.
3. Copy the Client ID, create a Client Secret.
4. Supabase **Authentication > Providers > Twitch**: turn on, paste both.

## 3. YouTube (through Google)

1. https://console.cloud.google.com > create a project.
2. **APIs & Services > Library**: enable **YouTube Data API v3**.
3. **OAuth consent screen**: External, app name Race On Stream, add the scope `.../auth/youtube.readonly`. While the app is in Testing, add yourself (and anyone else) as a test user. Google has to verify the app before strangers can connect YouTube, because YouTube scopes are sensitive.
4. **Credentials > Create credentials > OAuth client ID**: Web application. Authorized redirect URI: the Supabase callback URL.
5. Supabase **Authentication > Providers > Google**: turn on, paste the Client ID and secret.

## 4. Kick

Kick has no ready-made Supabase sign-in, so a small Supabase Edge Function handles it. The Kick client secret lives only in that function.

1. In Supabase **SQL Editor**, run `supabase/migrations/0002_platform_links.sql`.
2. https://kick.com > Settings > **Developer** > create an app.
   - Redirect URL: `https://timothyrmccaslin-sys.github.io/RoS/account/kick/`
   - Scopes: read user information, read channel information, write to chat, subscribe to events.
   - Copy the **Client ID** and **Client Secret**.
3. Put the Client ID in `account/config.js` as `kickClientId` (it's public), or send it to me.
4. Supabase **Edge Functions > Deploy a new function > Via editor**. Name it `kick-link`, replace the sample code with all of `supabase/functions/kick-link/index.ts`, and deploy. Leave "Verify JWT" on.
5. Supabase **Edge Functions > Secrets**, add:
   - `KICK_CLIENT_ID`: the Client ID
   - `KICK_CLIENT_SECRET`: the Client Secret
   - `KICK_REDIRECT_URI`: `https://timothyrmccaslin-sys.github.io/RoS/account/kick/`

## 5. Try it

1. Open `/account/`, choose **Join with a code**, use the owner code, sign up, confirm your email, sign in.
2. Your own invite code shows on the account page. **Copy** gives a link that fills the code in.
3. Connect Twitch, YouTube and Kick. Each one goes through that platform's sign-in and comes back to the account page.

## Notes

- Signing in *with* Twitch or Google directly doesn't create an account: without a code the hook blocks it. Members create the account with email first, then connect platforms.
- One platform account can only be connected to one member.
- Kick tokens are stored server-side (table `platform_tokens`, readable only with the service role). Twitch and YouTube tokens aren't kept yet: reading chat and streaming to a member's channels will need them on a server. That's the next step; this page links the accounts.
