# Okta

Use `AUTH_PROVIDER=oidc`.

## In the Okta Admin Console

**Applications → Create App Integration → OIDC - OpenID Connect → Web Application**:

| Setting | Value |
| --- | --- |
| Grant type | Authorization Code |
| Sign-in redirect URIs | `<APP_ORIGIN>/auth/callback` |
| Client authentication | Client secret |
| Assignments | the people or groups who may sign in |

The issuer is your org's authorization server, `https://example.okta.com`, or a custom one such as
`https://example.okta.com/oauth2/default`.

## Settings

```
AUTH_PROVIDER=oidc
AUTH_ISSUER=https://example.okta.com
AUTH_CLIENT_ID=0oa…
AUTH_CLIENT_SECRET=…
```

Okta's "Client secret" authenticates with HTTP Basic, the default `AUTH_TOKEN_AUTH_METHOD`.

**Admins by group.** On the application's **Sign On** tab, set the groups claim: type Filter, name
`groups`, filter "Matches regex" `.*` (or a narrower one). With the org authorization server the
claim is sent only for the `groups` scope:

```
AUTH_SCOPES=openid email profile groups
AUTH_ADMIN_RULE=claim:groups=artifacts-admins
```

A custom authorization server adds the claim under **Security → API → Authorization Servers →
Claims** instead (include in the ID token, value type Groups).
