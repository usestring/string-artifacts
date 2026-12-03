import {
  assertClientCredentials,
  callbackURL,
  identityFrom,
  newLoginAttempt,
  readCallback,
  readLoginAttempt,
  redirectToProvider,
  refuse,
  START_AGAIN,
  type LoginProvider
} from "./provider";

export const GITHUB_AUTHORIZE = "https://github.com/login/oauth/authorize";
export const GITHUB_TOKEN = "https://github.com/login/oauth/access_token";
export const GITHUB_API = "https://api.github.com";

type GitHubEmail = { email?: unknown; primary?: unknown; verified?: unknown };

/** GitHub is OAuth 2 without OpenID Connect: the person is read from the API with the access token. */
export const github: LoginProvider = {
  async start(config, returnPath, retried) {
    const { clientID } = assertClientCredentials(config);
    const attempt = await newLoginAttempt(config, returnPath, retried);
    const authorize = new URL(GITHUB_AUTHORIZE);
    authorize.search = new URLSearchParams({
      client_id: clientID,
      redirect_uri: callbackURL(config),
      scope: config.auth.scopes,
      state: attempt.state,
      code_challenge: attempt.challenge,
      code_challenge_method: "S256"
    }).toString();
    return redirectToProvider(authorize, attempt, returnPath);
  },

  async finish(config, request, url) {
    const callback = readCallback(url, readLoginAttempt(config, request));
    if ("refusal" in callback) return callback;
    const { clientID, clientSecret } = assertClientCredentials(config);
    const tokenResponse = await fetch(GITHUB_TOKEN, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({
        client_id: clientID,
        client_secret: clientSecret,
        code: callback.code,
        redirect_uri: callbackURL(config),
        code_verifier: callback.verifier
      })
    });
    if (!tokenResponse.ok) throw new Error(`GitHub token exchange failed with ${tokenResponse.status}`);
    // WHY: GitHub answers a bad code or verifier with 200 and an error field, not a 4xx.
    const tokens = (await tokenResponse.json()) as { access_token?: string; error?: string };
    if (tokens.error) return refuse(`GitHub refused the code: ${tokens.error}`, START_AGAIN);
    if (!tokens.access_token) throw new Error("GitHub's token response had no access_token");

    // WHY: GitHub's API refuses requests without a User-Agent.
    const headers = { authorization: `Bearer ${tokens.access_token}`, accept: "application/vnd.github+json", "user-agent": "string-artifacts" };
    const [userResponse, emailsResponse] = await Promise.all([fetch(`${GITHUB_API}/user`, { headers }), fetch(`${GITHUB_API}/user/emails`, { headers })]);
    if (!userResponse.ok) throw new Error(`GitHub /user failed with ${userResponse.status}`);
    if (!emailsResponse.ok) throw new Error(`GitHub /user/emails failed with ${emailsResponse.status}`);
    const user = (await userResponse.json()) as { id?: unknown; login?: unknown; name?: unknown };
    const emails = (await emailsResponse.json()) as GitHubEmail[];
    if (typeof user.id !== "number") throw new Error("GitHub /user had no numeric id");
    const primary = Array.isArray(emails) ? emails.find((entry) => entry.primary === true && entry.verified === true) : undefined;
    if (typeof primary?.email !== "string") {
      return { refusal: "Your GitHub account has no verified primary email address. Verify one on GitHub, then sign in again." };
    }
    const name = typeof user.name === "string" && user.name ? user.name : typeof user.login === "string" ? user.login : "";
    return { identity: identityFrom(config, { subject: String(user.id), email: primary.email, emailVerified: true, name, claims: {} }) };
  }
};
