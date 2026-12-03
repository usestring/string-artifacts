package artifacts

import (
	"bytes"
	"cmp"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// LoginOptions configures a sign-in in the browser.
type LoginOptions struct {
	// BaseURL is the instance's app origin.
	BaseURL string
	// ClientName is what the consent page calls this app, such as "artifacts CLI on ana-laptop".
	ClientName string
	// ReadOnly asks for a connection that only reads; otherwise it asks to write too, which the person may refuse.
	ReadOnly bool
	// HTTPClient sends the requests. Nil means one that never follows a redirect.
	HTTPClient *http.Client
}

// LoginTokens is a new connection: the client it was made for and its tokens. ExpiresAt is when the access token
// stops working, zero when the server did not say.
type LoginTokens struct {
	ClientID string
	OAuthTokens
	ExpiresAt time.Time
}

// Login is a sign-in in progress, the OAuth authorization code flow with PKCE that a native app makes (RFC 8252):
// open URL in the person's browser, where they choose what the connection may do, and Wait for the browser to come
// back to the loopback address this process listens on. A person whose browser runs on another machine pastes the
// address it ended on into Finish instead.
type Login struct {
	// URL is the consent page to open.
	URL string

	http        *http.Client
	issuer      string
	tokenURL    string
	clientID    string
	redirectURI string
	verifier    string
	state       string
	server      *http.Server
	once        sync.Once
	done        chan struct{}
	result      *LoginTokens
	err         error
}

// ErrNotThisSignIn is an address that is not one this sign-in's browser ended on, such as another sign-in's or the
// consent page's: the sign-in carries on, for the browser or another paste.
var ErrNotThisSignIn = errors.New("not the address this sign-in's browser ended on")

type authorizationServer struct {
	Issuer                string `json:"issuer"`
	AuthorizationEndpoint string `json:"authorization_endpoint"`
	TokenEndpoint         string `json:"token_endpoint"`
	RegistrationEndpoint  string `json:"registration_endpoint"`
}

func loginHTTP(client *http.Client) *http.Client {
	if client != nil {
		return client
	}
	return &http.Client{Timeout: 30 * time.Second, CheckRedirect: noRedirect}
}

// tokenReply is what a token endpoint returns. ExpiresIn is a pointer so that 0, which asks for renewing at once,
// differs from a reply that does not say.
type tokenReply struct {
	OAuthTokens
	ExpiresIn *int `json:"expires_in"`
}

func (r tokenReply) tokens(clientID string) *LoginTokens {
	tokens := &LoginTokens{ClientID: clientID, OAuthTokens: r.OAuthTokens}
	if r.ExpiresIn != nil {
		tokens.ExpiresIn = *r.ExpiresIn
		tokens.ExpiresAt = time.Now().Add(time.Duration(*r.ExpiresIn) * time.Second)
	}
	return tokens
}

// exchange sends a request to an OAuth endpoint and decodes its JSON reply into out, or its refusal into an *Error.
func exchange(ctx context.Context, client *http.Client, method, target string, form url.Values, body any, out any) error {
	var payload io.Reader
	contentType := ""
	switch {
	case form != nil:
		payload, contentType = strings.NewReader(form.Encode()), "application/x-www-form-urlencoded"
	case body != nil:
		raw, err := json.Marshal(body)
		if err != nil {
			return err
		}
		payload, contentType = bytes.NewReader(raw), "application/json"
	}
	req, err := http.NewRequestWithContext(ctx, method, target, payload)
	if err != nil {
		return err
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", userAgent)
	resp, raw, err := roundTrip(client, req, MaxResponseBytes)
	if err != nil {
		return err
	}
	var reply struct {
		Error            string `json:"error"`
		ErrorDescription string `json:"error_description"`
	}
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		_ = json.Unmarshal(raw, &reply)
		message := cmp.Or(reply.ErrorDescription, reply.Error, snippet(raw), fmt.Sprintf("%s answered %d", req.URL.Path, resp.StatusCode))
		e := errorFor(resp.StatusCode, errorBody{Message: message, Code: reply.Error})
		// An OAuth server refuses a spent or unknown code or token with 400 invalid_grant: signing in again is the remedy.
		if reply.Error == "invalid_grant" && resp.StatusCode < 500 {
			e.kind = ErrUnauthorized
		}
		return e
	}
	if out == nil || len(raw) == 0 {
		return nil
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return &Error{Status: resp.StatusCode, kind: ErrServer, Message: fmt.Sprintf("%s sent a reply that is not JSON", req.URL.Path), Err: err}
	}
	return nil
}

func randomToken(bytes int) (string, error) {
	raw := make([]byte, bytes)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(raw), nil
}

// discover reads the instance's authorization server metadata (RFC 8414), which a server before OAuth answers with 404.
func discover(ctx context.Context, client *http.Client, base string) (*authorizationServer, error) {
	var meta authorizationServer
	err := exchange(ctx, client, http.MethodGet, base+"/.well-known/oauth-authorization-server", nil, nil, &meta)
	if errors.Is(err, ErrNotFound) {
		return nil, refused(ErrNotFound, "%s does not offer sign-in in the browser; sign in with an API key from its Agents page", base)
	}
	if err != nil {
		return nil, err
	}
	if meta.AuthorizationEndpoint == "" || meta.TokenEndpoint == "" || meta.RegistrationEndpoint == "" {
		return nil, refused(ErrServer, "%s's OAuth metadata names no authorization, token or registration endpoint", base)
	}
	return &meta, nil
}

// StartLogin registers this app with the instance (RFC 7591), listens on a loopback port for the browser to come back
// to, and returns the sign-in with the consent page's address. Close it when done.
func StartLogin(ctx context.Context, opts LoginOptions) (*Login, error) {
	baseURL, err := baseURLOf(opts.BaseURL)
	if err != nil {
		return nil, err
	}
	client := loginHTTP(opts.HTTPClient)
	meta, err := discover(ctx, client, baseURL)
	if err != nil {
		return nil, err
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("listen on a loopback port for the browser to come back to: %w", err)
	}
	l := &Login{http: client, issuer: meta.Issuer, tokenURL: meta.TokenEndpoint, done: make(chan struct{})}
	// RFC 8252 §7.3: the server matches a loopback redirect by everything but its port, which is picked here as it runs.
	registered := "http://127.0.0.1/callback"
	l.redirectURI = fmt.Sprintf("http://127.0.0.1:%d/callback", listener.Addr().(*net.TCPAddr).Port)
	var registration struct {
		ClientID string `json:"client_id"`
	}
	name := cmp.Or(opts.ClientName, "String Artifacts for Go")
	request := map[string]any{"client_name": name, "redirect_uris": []string{registered}, "grant_types": []string{"authorization_code", "refresh_token"}, "response_types": []string{"code"}, "token_endpoint_auth_method": "none"}
	if err := exchange(ctx, client, http.MethodPost, meta.RegistrationEndpoint, nil, request, &registration); err != nil {
		listener.Close()
		return nil, err
	}
	l.clientID = registration.ClientID
	if l.verifier, err = randomToken(32); err == nil {
		l.state, err = randomToken(24)
	}
	if err != nil {
		listener.Close()
		return nil, err
	}
	challenge := sha256.Sum256([]byte(l.verifier))
	scope := "read write"
	if opts.ReadOnly {
		scope = "read"
	}
	query := url.Values{
		"response_type":         {"code"},
		"client_id":             {l.clientID},
		"redirect_uri":          {l.redirectURI},
		"scope":                 {scope},
		"state":                 {l.state},
		"code_challenge":        {base64.RawURLEncoding.EncodeToString(challenge[:])},
		"code_challenge_method": {"S256"},
	}
	l.URL = meta.AuthorizationEndpoint + "?" + query.Encode()
	l.server = &http.Server{Handler: http.HandlerFunc(l.callback), ReadHeaderTimeout: 10 * time.Second}
	go func() { _ = l.server.Serve(listener) }()
	return l, nil
}

const loginPage = `<!doctype html><meta charset="utf-8"><title>String Artifacts</title><body style="font:16px system-ui;margin:48px"><h1>%s</h1><p>%s</p></body>`

// callback is the loopback address the browser comes back to. It exchanges the code before it answers, so the page
// says whether the sign-in worked; a request without this sign-in's state, from anything else that finds the port,
// is turned away and changes nothing.
func (l *Login) callback(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/callback" {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	if r.URL.Query().Get("state") != l.state {
		w.WriteHeader(http.StatusBadRequest)
		fmt.Fprintf(w, loginPage, "Not signed in", "This is not the sign-in the terminal is waiting for.")
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	code, err := l.codeOf(r.URL.Query())
	if _, err = l.finish(ctx, code, err); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		fmt.Fprintf(w, loginPage, "Not signed in", html.EscapeString(err.Error()))
		return
	}
	fmt.Fprintf(w, loginPage, "Signed in", "You can close this tab and go back to the terminal.")
}

// codeOf checks a redirect of this sign-in's: the issuer it came from (RFC 9207) and a code.
func (l *Login) codeOf(params url.Values) (string, error) {
	if iss := params.Get("iss"); iss != "" && l.issuer != "" && iss != l.issuer {
		return "", refused(ErrBadRequest, "the browser came back from %s, not %s", iss, l.issuer)
	}
	if reason := params.Get("error"); reason != "" {
		return "", refused(ErrForbidden, "the sign-in was not allowed: %s", cmp.Or(params.Get("error_description"), reason))
	}
	if params.Get("code") == "" {
		return "", refused(ErrBadRequest, "the browser came back without a code")
	}
	return params.Get("code"), nil
}

// Wait waits for the browser to come back and its code to be exchanged for tokens.
func (l *Login) Wait(ctx context.Context) (*LoginTokens, error) {
	select {
	case <-l.done:
		return l.result, l.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// Finish takes the address the browser ended on, pasted by a person whose browser could not reach this machine, and
// exchanges its code for tokens. An address without this sign-in's state is an ErrNotThisSignIn, and the sign-in
// carries on.
func (l *Login) Finish(ctx context.Context, redirected string) (*LoginTokens, error) {
	parsed, err := url.Parse(strings.TrimSpace(redirected))
	if err != nil || parsed.Query().Get("state") != l.state {
		return nil, &Error{kind: ErrBadRequest, Message: "that is not the address the browser ended on after this sign-in", Err: ErrNotThisSignIn}
	}
	code, err := l.codeOf(parsed.Query())
	return l.finish(ctx, code, err)
}

// finish exchanges a code once, whichever of the browser and Finish brings one first: a code used twice ends its
// connection.
func (l *Login) finish(ctx context.Context, code string, failed error) (*LoginTokens, error) {
	l.once.Do(func() {
		defer close(l.done)
		if failed != nil {
			l.err = failed
			return
		}
		form := url.Values{"grant_type": {"authorization_code"}, "code": {code}, "redirect_uri": {l.redirectURI}, "client_id": {l.clientID}, "code_verifier": {l.verifier}}
		var reply tokenReply
		if err := exchange(ctx, l.http, http.MethodPost, l.tokenURL, form, nil, &reply); err != nil {
			l.err = err
			return
		}
		if reply.AccessToken == "" || reply.RefreshToken == "" {
			l.err = refused(ErrServer, "the token endpoint sent no access or refresh token")
			return
		}
		l.result = reply.tokens(l.clientID)
	})
	<-l.done
	return l.result, l.err
}

// Close stops listening for the browser.
func (l *Login) Close() error {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	return l.server.Shutdown(ctx)
}

// RefreshLogin renews a connection's access token with its refresh token. The reply carries a new refresh token to
// store in place of the old one, which works once: used again, it ends the connection. ErrUnauthorized means signing
// in again; a token endpoint that is down or busy fails with the error to retry instead.
func RefreshLogin(ctx context.Context, baseURL, clientID, refreshToken string, httpClient *http.Client) (*LoginTokens, error) {
	base, err := baseURLOf(baseURL)
	if err != nil {
		return nil, err
	}
	return renewTokens(ctx, loginHTTP(httpClient), base+"/oauth/token", clientID, refreshToken)
}

func renewTokens(ctx context.Context, client *http.Client, tokenURL, clientID, refreshToken string) (*LoginTokens, error) {
	form := url.Values{"grant_type": {"refresh_token"}, "refresh_token": {refreshToken}, "client_id": {clientID}}
	var reply tokenReply
	err := exchange(ctx, client, http.MethodPost, tokenURL, form, nil, &reply)
	if err == nil && reply.AccessToken == "" {
		err = &Error{Status: http.StatusOK, kind: ErrServer, Message: "the token endpoint sent no access token"}
	}
	var e *Error
	if errors.As(err, &e) {
		e.Message = "could not renew the OAuth access token: " + e.Message
		// Only a refusal of the token means signing in again; an endpoint that is down, busy or answers nonsense is a
		// failure to retry.
		if e.Status >= 400 && e.Status < 500 && e.Status != http.StatusTooManyRequests {
			e.Status, e.kind = http.StatusUnauthorized, ErrUnauthorized
		}
	}
	if err != nil {
		return nil, err
	}
	return reply.tokens(clientID), nil
}

// RevokeLogin ends a connection with its refresh token (RFC 7009); a token already revoked or unknown is no error.
func RevokeLogin(ctx context.Context, baseURL, clientID, refreshToken string, httpClient *http.Client) error {
	base, err := baseURLOf(baseURL)
	if err != nil {
		return err
	}
	form := url.Values{"token": {refreshToken}, "token_type_hint": {"refresh_token"}, "client_id": {clientID}}
	return exchange(ctx, loginHTTP(httpClient), http.MethodPost, base+"/oauth/revoke", form, nil, nil)
}
