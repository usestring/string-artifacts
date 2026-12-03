package cli

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"sync"
	"time"

	artifacts "github.com/usestring/string-artifacts/sdks/go"
)

// session is how a run calls its server.
type session struct {
	client *artifacts.Client
	server string
	// profile is the profile it came from; empty when ARTIFACTS_KEY gave the key.
	profile string
	auth    string
}

// signInError is a run with nothing to sign in with, or whose sign-in has ended.
type signInError struct{ message string }

func (e signInError) Error() string { return e.message }
func (e signInError) Unwrap() error { return artifacts.ErrUnauthorized }

// refreshBefore is how much life an access token needs left for a run to use it as it is; one with less is renewed
// first, so most commands never see it run out.
const refreshBefore = 15 * time.Minute

func (a *app) clientName() string { return "artifacts CLI " + a.env.Version }

// limits are what one version may hold, the server's defaults unless ARTIFACTS_MAX_FILES or ARTIFACTS_MAX_MEGABYTES
// match an instance that sets its own.
func (a *app) limits() artifacts.Limits {
	var limits artifacts.Limits
	if files, err := strconv.Atoi(a.env.Getenv("ARTIFACTS_MAX_FILES")); err == nil && files > 0 {
		limits.Files = files
	}
	if megabytes, err := strconv.Atoi(a.env.Getenv("ARTIFACTS_MAX_MEGABYTES")); err == nil && megabytes > 0 {
		limits.Bytes = int64(megabytes) << 20
	}
	return limits
}

func (a *app) keyClient(server, key string) (*artifacts.Client, error) {
	return artifacts.New(artifacts.Options{BaseURL: server, APIKey: key, ClientName: a.clientName(), Limits: a.limits()})
}

// usesEnvKey reports whether ARTIFACTS_KEY is this run's key: it is set, and no --profile names a profile instead.
func (a *app) usesEnvKey() bool { return a.env.Getenv("ARTIFACTS_KEY") != "" && a.profile == "" }

// connect finds what this run calls the server with: ARTIFACTS_KEY with ARTIFACTS_URL, or the profile's own key or
// browser connection.
func (a *app) connect() (*session, error) {
	if a.session != nil {
		return a.session, nil
	}
	if a.usesEnvKey() {
		server, err := a.server()
		if err != nil {
			return nil, err
		}
		client, err := a.keyClient(server, a.env.Getenv("ARTIFACTS_KEY"))
		if err != nil {
			return nil, err
		}
		a.session = &session{client: client, server: client.BaseURL(), auth: "key"}
		return a.session, nil
	}
	s, name, p, err := a.current()
	if err != nil {
		return nil, err
	}
	if p == nil {
		return nil, signInError{fmt.Sprintf("not signed in (profile %q); run artifacts login --server URL", name)}
	}
	var client *artifacts.Client
	if p.OAuth != nil {
		tokens, err := a.freshTokens(s, name, p)
		if err != nil {
			return nil, err
		}
		transport := &renewing{base: http.DefaultTransport, token: tokens.AccessToken, renew: func(refused string) (string, error) {
			auth, err := a.renewed(s, name, func(current *oauthAuth) bool { return current.AccessToken != refused })
			if err != nil {
				return "", err
			}
			return auth.AccessToken, nil
		}}
		options := artifacts.Options{BaseURL: p.Server, AccessToken: tokens.AccessToken, ClientName: a.clientName(), Limits: a.limits(), HTTPClient: &http.Client{Transport: transport, CheckRedirect: noRedirect}}
		if client, err = artifacts.New(options); err != nil {
			return nil, err
		}
	} else if client, err = a.keyClient(p.Server, p.Key); err != nil {
		return nil, err
	}
	a.session = &session{client: client, server: client.BaseURL(), profile: name, auth: p.auth()}
	return a.session, nil
}

// noRedirect keeps a call where it was sent, so a token goes nowhere else.
func noRedirect(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

// renewing sends a browser connection's calls with its newest access token. When the server refuses one, as it does
// once the token lapses during a long run, it renews the token under the profiles lock and sends the call again.
type renewing struct {
	base  http.RoundTripper
	renew func(refused string) (string, error)
	mu    sync.Mutex
	token string
}

func (r *renewing) RoundTrip(req *http.Request) (*http.Response, error) {
	// Only a call that carries the token gets it: a download from the content host carries none.
	if req.Header.Get("Authorization") == "" {
		return r.base.RoundTrip(req)
	}
	r.mu.Lock()
	token := r.token
	r.mu.Unlock()
	resp, err := r.base.RoundTrip(bearing(req, token))
	if err != nil || resp.StatusCode != http.StatusUnauthorized || (req.Body != nil && req.GetBody == nil) {
		return resp, err
	}
	renewed, err := r.renew(token)
	if err != nil || renewed == token {
		return resp, nil
	}
	resp.Body.Close()
	r.mu.Lock()
	r.token = renewed
	r.mu.Unlock()
	again := bearing(req, renewed)
	if req.GetBody != nil {
		if again.Body, err = req.GetBody(); err != nil {
			return nil, err
		}
	}
	return r.base.RoundTrip(again)
}

func bearing(req *http.Request, token string) *http.Request {
	clone := req.Clone(req.Context())
	clone.Header.Set("Authorization", "Bearer "+token)
	return clone
}

// current is the profile a run uses, nil when there is none.
func (a *app) current() (*store, string, *profile, error) {
	s, err := a.store()
	if err != nil {
		return nil, "", nil, err
	}
	cfg, err := s.load()
	if err != nil {
		return nil, "", nil, err
	}
	name := a.profileName(cfg)
	return s, name, cfg.Profiles[name], nil
}

// server is the server a run calls, found without signing in: ARTIFACTS_URL with ARTIFACTS_KEY, which never goes to a
// profile's server, else the profile's.
func (a *app) server() (string, error) {
	if a.session != nil {
		return a.session.server, nil
	}
	if a.usesEnvKey() {
		if server := a.env.Getenv("ARTIFACTS_URL"); server != "" {
			return server, nil
		}
		return "", usagef("ARTIFACTS_KEY needs ARTIFACTS_URL, the server's address, such as https://artifacts.example.com")
	}
	_, name, p, err := a.current()
	switch {
	case err != nil:
		return "", err
	case p == nil:
		return "", signInError{fmt.Sprintf("not signed in (profile %q); run artifacts login --server URL", name)}
	}
	return p.Server, nil
}

func (a *app) client() (*artifacts.Client, error) {
	s, err := a.connect()
	if err != nil {
		return nil, err
	}
	return s.client, nil
}

func fresh(tokens *oauthAuth) bool {
	if tokens.ExpiresAt == "" {
		return true
	}
	at, err := time.Parse(time.RFC3339, tokens.ExpiresAt)
	return err == nil && time.Until(at) > refreshBefore
}

// stored is a connection's tokens as a profile keeps them. A renewal that sends no new refresh token keeps the one
// before.
func stored(tokens *artifacts.LoginTokens, refreshToken string) *oauthAuth {
	auth := &oauthAuth{ClientID: tokens.ClientID, AccessToken: tokens.AccessToken, RefreshToken: cmp.Or(tokens.RefreshToken, refreshToken), Scope: tokens.Scope}
	if !tokens.ExpiresAt.IsZero() {
		auth.ExpiresAt = tokens.ExpiresAt.UTC().Format(time.RFC3339)
	}
	return auth
}

// freshTokens is the profile's connection with an access token that has time left.
func (a *app) freshTokens(s *store, name string, p *profile) (*oauthAuth, error) {
	if fresh(p.OAuth) {
		return p.OAuth, nil
	}
	return a.renewed(s, name, fresh)
}

// renewed is the profile's connection as saved now, when usable says it will do, which another command may have seen
// to; otherwise renewed under the lock from the refresh token saved now. A refresh token works once, and one used
// again a minute later ends the connection.
func (a *app) renewed(s *store, name string, usable func(*oauthAuth) bool) (*oauthAuth, error) {
	ended := signInError{fmt.Sprintf("the sign-in of profile %q has ended or expired; run artifacts login", name)}
	var renewed *oauthAuth
	err := s.update(func(cfg *config) error {
		current := cfg.Profiles[name]
		if current == nil || current.OAuth == nil {
			return ended
		}
		if usable(current.OAuth) {
			renewed = current.OAuth
			return nil
		}
		// A renewal the server made is saved even when the run is stopped meanwhile: its old refresh token is spent.
		tokens, err := artifacts.RefreshLogin(context.WithoutCancel(a.ctx), current.Server, current.OAuth.ClientID, current.OAuth.RefreshToken, nil)
		if errors.Is(err, artifacts.ErrUnauthorized) {
			return ended
		}
		if err != nil {
			return err
		}
		current.OAuth = stored(tokens, current.OAuth.RefreshToken)
		renewed = current.OAuth
		return nil
	})
	return renewed, err
}
