package artifacts

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// authorizationServer is an OAuth server as String Artifacts runs one: metadata, registration, codes and tokens.
type fakeAuthorization struct {
	server     *httptest.Server
	mu         sync.Mutex
	challenge  string
	redirect   string
	exchanges  atomic.Int32
	revoked    []url.Values
	registered map[string]any
}

func newAuthorization(t *testing.T) *fakeAuthorization {
	t.Helper()
	f := &fakeAuthorization{}
	f.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		base := f.server.URL
		switch r.URL.Path {
		case "/.well-known/oauth-authorization-server":
			fmt.Fprintf(w, `{"issuer":%q,"authorization_endpoint":%q,"token_endpoint":%q,"registration_endpoint":%q}`, base, base+"/oauth/authorize", base+"/oauth/token", base+"/oauth/register")
		case "/oauth/register":
			body, _ := io.ReadAll(r.Body)
			f.mu.Lock()
			_ = json.Unmarshal(body, &f.registered)
			f.mu.Unlock()
			w.WriteHeader(http.StatusCreated)
			fmt.Fprint(w, `{"client_id":"cli_1"}`)
		case "/oauth/token":
			_ = r.ParseForm()
			f.exchanges.Add(1)
			verifier := sha256.Sum256([]byte(r.Form.Get("code_verifier")))
			f.mu.Lock()
			ok := r.Form.Get("code") == "code_1" && r.Form.Get("client_id") == "cli_1" && r.Form.Get("redirect_uri") == f.redirect &&
				base64.RawURLEncoding.EncodeToString(verifier[:]) == f.challenge
			f.mu.Unlock()
			if !ok {
				w.WriteHeader(http.StatusBadRequest)
				fmt.Fprint(w, `{"error":"invalid_grant","error_description":"This code is unknown"}`)
				return
			}
			fmt.Fprint(w, `{"access_token":"oat_1","refresh_token":"ort_1","token_type":"Bearer","expires_in":3600,"scope":"read write"}`)
		case "/oauth/revoke":
			_ = r.ParseForm()
			f.mu.Lock()
			f.revoked = append(f.revoked, r.Form)
			f.mu.Unlock()
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(f.server.Close)
	return f
}

// consent reads the sign-in's consent address as the server would, and returns where the browser goes back to.
func (f *fakeAuthorization) consent(t *testing.T, address string, fields url.Values) string {
	t.Helper()
	parsed, err := url.Parse(address)
	if err != nil {
		t.Fatal(err)
	}
	query := parsed.Query()
	if query.Get("code_challenge_method") != "S256" || query.Get("response_type") != "code" || query.Get("client_id") != "cli_1" || query.Get("scope") != "read write" {
		t.Fatalf("authorization request %v", query)
	}
	f.mu.Lock()
	f.challenge, f.redirect = query.Get("code_challenge"), query.Get("redirect_uri")
	f.mu.Unlock()
	back := url.Values{"state": {query.Get("state")}, "iss": {f.server.URL}}
	for name, values := range fields {
		back[name] = values
	}
	return query.Get("redirect_uri") + "?" + back.Encode()
}

func TestLoginThroughTheLoopback(t *testing.T) {
	f := newAuthorization(t)
	ctx := context.Background()
	login, err := StartLogin(ctx, LoginOptions{BaseURL: f.server.URL + "/", ClientName: "artifacts CLI on test"})
	if err != nil {
		t.Fatal(err)
	}
	defer login.Close()
	if !strings.HasPrefix(login.URL, f.server.URL+"/oauth/authorize?") {
		t.Fatalf("consent page %s", login.URL)
	}
	if f.registered["client_name"] != "artifacts CLI on test" || fmt.Sprint(f.registered["redirect_uris"]) != "[http://127.0.0.1/callback]" || f.registered["token_endpoint_auth_method"] != "none" {
		t.Fatalf("registration %v", f.registered)
	}
	back := f.consent(t, login.URL, url.Values{"code": {"code_1"}})
	if !strings.HasPrefix(back, "http://127.0.0.1:") {
		t.Fatalf("redirect %s", back)
	}
	response, err := http.Get(back)
	if err != nil {
		t.Fatal(err)
	}
	page, _ := io.ReadAll(response.Body)
	response.Body.Close()
	if response.StatusCode != http.StatusOK || !strings.Contains(string(page), "Signed in") {
		t.Fatalf("the browser saw %d %s", response.StatusCode, page)
	}
	tokens, err := login.Wait(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if tokens.ClientID != "cli_1" || tokens.AccessToken != "oat_1" || tokens.RefreshToken != "ort_1" || time.Until(tokens.ExpiresAt) < 59*time.Minute {
		t.Fatalf("tokens %+v", tokens)
	}
	// A pasted address after the browser already came back exchanges nothing more: a code used twice ends its connection.
	if again, err := login.Finish(ctx, back); err != nil || again != tokens || f.exchanges.Load() != 1 {
		t.Fatalf("finish after wait: %v %v, %d exchanges", again, err, f.exchanges.Load())
	}
}

func TestLoginByPastedAddress(t *testing.T) {
	f := newAuthorization(t)
	ctx := context.Background()
	login, err := StartLogin(ctx, LoginOptions{BaseURL: f.server.URL, ReadOnly: true})
	if err != nil {
		t.Fatal(err)
	}
	defer login.Close()
	if !strings.Contains(login.URL, "scope=read&") {
		t.Fatalf("a read-only sign-in asked for %s", login.URL)
	}
	query, _ := url.Parse(login.URL)
	f.mu.Lock()
	f.challenge, f.redirect = query.Query().Get("code_challenge"), query.Query().Get("redirect_uri")
	f.mu.Unlock()
	back := query.Query().Get("redirect_uri") + "?" + url.Values{"code": {"code_1"}, "state": {query.Query().Get("state")}}.Encode()
	tokens, err := login.Finish(ctx, "  "+back+"\n")
	if err != nil || tokens.AccessToken != "oat_1" {
		t.Fatalf("pasted: %+v %v", tokens, err)
	}
}

func TestLoginRefusals(t *testing.T) {
	ctx := context.Background()
	cases := []struct {
		name   string
		fields url.Values
		state  string
		kind   error
		text   string
	}{
		{"denied", url.Values{"error": {"access_denied"}, "error_description": {"The person declined to connect"}}, "", ErrForbidden, "The person declined to connect"},
		{"no code", url.Values{}, "", ErrBadRequest, "without a code"},
		{"another issuer", url.Values{"code": {"code_1"}, "iss": {"https://evil.example"}}, "", ErrBadRequest, "came back from https://evil.example"},
	}
	for _, tc := range cases {
		f := newAuthorization(t)
		login, err := StartLogin(ctx, LoginOptions{BaseURL: f.server.URL})
		if err != nil {
			t.Fatal(err)
		}
		back := f.consent(t, login.URL, tc.fields)
		if tc.state != "" {
			back = strings.Replace(back, "state=", "state="+tc.state+"&ignored=", 1)
		}
		response, err := http.Get(back)
		if err != nil {
			t.Fatal(err)
		}
		response.Body.Close()
		_, err = login.Wait(ctx)
		if !errors.Is(err, tc.kind) || !strings.Contains(err.Error(), tc.text) || response.StatusCode != http.StatusBadRequest {
			t.Errorf("%s: %d %v", tc.name, response.StatusCode, err)
		}
		if f.exchanges.Load() != 0 {
			t.Errorf("%s: a refused redirect exchanged a code", tc.name)
		}
		login.Close()
	}

	// A request without this sign-in's state, from anything else that finds the port, or pasted by mistake, is turned
	// away and the sign-in carries on: the browser's own redirect then signs in.
	f := newAuthorization(t)
	login, err := StartLogin(ctx, LoginOptions{BaseURL: f.server.URL})
	if err != nil {
		t.Fatal(err)
	}
	defer login.Close()
	back := f.consent(t, login.URL, url.Values{"code": {"code_1"}})
	stray := strings.Replace(back, "state=", "state=someone-else&ignored=", 1)
	response, err := http.Get(stray)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if _, err := login.Finish(ctx, stray); response.StatusCode != http.StatusBadRequest || !errors.Is(err, ErrNotThisSignIn) {
		t.Fatalf("another sign-in's redirect: %d, %v", response.StatusCode, err)
	}
	response, err = http.Get(back)
	if err != nil {
		t.Fatal(err)
	}
	page, _ := io.ReadAll(response.Body)
	response.Body.Close()
	if tokens, err := login.Wait(ctx); err != nil || tokens.AccessToken != "oat_1" || !strings.Contains(string(page), "Signed in") {
		t.Fatalf("the real redirect after a stray one: %v %s", err, page)
	}

	none := httptest.NewServer(http.NotFoundHandler())
	defer none.Close()
	if _, err := StartLogin(ctx, LoginOptions{BaseURL: none.URL}); !errors.Is(err, ErrNotFound) || !strings.Contains(err.Error(), "sign in with an API key") {
		t.Fatalf("a server without OAuth: %v", err)
	}
}

func TestRevokeLogin(t *testing.T) {
	f := newAuthorization(t)
	if err := RevokeLogin(context.Background(), f.server.URL, "cli_1", "ort_1", nil); err != nil {
		t.Fatal(err)
	}
	if len(f.revoked) != 1 || f.revoked[0].Get("token") != "ort_1" || f.revoked[0].Get("client_id") != "cli_1" || f.revoked[0].Get("token_type_hint") != "refresh_token" {
		t.Fatalf("revoked %v", f.revoked)
	}
}

func TestRefreshLogin(t *testing.T) {
	replies := []struct {
		status int
		body   string
	}{
		{http.StatusOK, `{"access_token":"oat_2","refresh_token":"ort_2","token_type":"Bearer","expires_in":3600,"scope":"read write"}`},
		{http.StatusBadRequest, `{"error":"invalid_grant","error_description":"This refresh token was already used"}`},
		{http.StatusServiceUnavailable, `{"error":"temporarily_unavailable"}`},
		{http.StatusOK, `<html>not a token</html>`},
		{http.StatusBadGateway, "<!doctype html><title>502</title>" + strings.Repeat("<p>proxy</p>", 600)},
	}
	var forms []url.Values
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		reply := replies[len(forms)]
		forms = append(forms, r.Form)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(reply.status)
		fmt.Fprint(w, reply.body)
	}))
	t.Cleanup(server.Close)
	ctx := context.Background()
	tokens, err := RefreshLogin(ctx, server.URL+"/", "cli_1", "ort_1", nil)
	if err != nil || tokens.ClientID != "cli_1" || tokens.AccessToken != "oat_2" || tokens.RefreshToken != "ort_2" || time.Until(tokens.ExpiresAt) < 59*time.Minute {
		t.Fatalf("renewed %+v, %v", tokens, err)
	}
	if forms[0].Get("grant_type") != "refresh_token" || forms[0].Get("refresh_token") != "ort_1" || forms[0].Get("client_id") != "cli_1" {
		t.Fatalf("form %v", forms[0])
	}
	if _, err := RefreshLogin(ctx, server.URL, "cli_1", "ort_1", nil); !errors.Is(err, ErrUnauthorized) || !strings.Contains(err.Error(), "already used") {
		t.Fatalf("a spent refresh token: %v", err)
	}
	if _, err := RefreshLogin(ctx, server.URL, "cli_1", "ort_2", nil); errors.Is(err, ErrUnauthorized) || !errors.Is(err, ErrServer) {
		t.Fatalf("a token endpoint that is down needs no new sign-in: %v", err)
	}
	if _, err := RefreshLogin(ctx, server.URL, "cli_1", "ort_2", nil); errors.Is(err, ErrUnauthorized) || !errors.Is(err, ErrServer) {
		t.Fatalf("a token endpoint answering nonsense needs no new sign-in: %v", err)
	}
	if _, err := RefreshLogin(ctx, server.URL, "cli_1", "ort_2", nil); !errors.Is(err, ErrServer) || len(err.Error()) > 300 {
		t.Fatalf("a proxy's error page is cut short: %d characters, %v", len(err.Error()), errors.Is(err, ErrServer))
	}
	if _, err := RefreshLogin(ctx, "artifacts.example.com", "cli_1", "ort_2", nil); !errors.Is(err, ErrBadRequest) {
		t.Fatalf("an address without a scheme: %v", err)
	}
}
