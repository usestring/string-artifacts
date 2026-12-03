// Package artifacts is a client for String Artifacts: publish, read, version and share the pages people and agents
// make, against the hosted service or your own instance.
//
//	client, err := artifacts.New(artifacts.Options{BaseURL: "https://artifacts.example.com", APIKey: os.Getenv("ARTIFACTS_KEY")})
//	page, err := client.PublishArtifact(ctx, artifacts.PublishRequest{Title: "Q3 plan", HTML: html})
//
// An API key talks to the REST API; an OAuth access token talks to the MCP endpoint, the only place a token works.
// Failures are *Error values whose kind errors.Is matches: ErrNotFound, ErrForbidden, ErrVersionConflict, ErrTooLarge
// and the rest.
package artifacts

import (
	"bytes"
	"cmp"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Version is this module's version, which moves with the server API's.
const Version = "1.0.0"

// Transport is where calls go: the REST API or the MCP endpoint.
type Transport string

const (
	TransportREST Transport = "rest"
	TransportMCP  Transport = "mcp"
)

// ActAs names the person a key with delegation acts for.
type ActAs struct {
	Email string
}

// RetryPolicy says how often a call is tried again: after a 429 always, and after a 5xx or a lost connection only
// for calls that are safe to repeat.
type RetryPolicy struct {
	MaxRetries int
	// BaseDelay is the first retry's delay, doubled for each later one.
	BaseDelay time.Duration
	// MaxDelay caps computed backoff; Retry-After is honored in full.
	MaxDelay time.Duration
}

// OAuthTokens is what the token endpoint returns for a refresh.
type OAuthTokens struct {
	AccessToken  string `json:"access_token"`
	RefreshToken string `json:"refresh_token"`
	TokenType    string `json:"token_type"`
	ExpiresIn    int    `json:"expires_in"`
	Scope        string `json:"scope"`
}

// OAuth renews an OAuth connection's access token, which lasts an hour, from its refresh token.
type OAuth struct {
	// ClientID is the client the connection was made for.
	ClientID string
	// RefreshToken is the connection's refresh token. Each refresh replaces it, and an old one used again ends
	// the connection.
	RefreshToken string
	// OnTokens is called with each new pair of tokens; store the refresh token, which the next run needs.
	OnTokens func(OAuthTokens)
	// TokenURL is the token endpoint. Empty means the instance's /oauth/token.
	TokenURL string
}

// DefaultRetryPolicy is what a client without Options.Retry uses.
var DefaultRetryPolicy = RetryPolicy{MaxRetries: 2, BaseDelay: 500 * time.Millisecond, MaxDelay: 30 * time.Second}

// Options configures a Client.
type Options struct {
	// BaseURL is the instance's app origin, such as https://artifacts.example.com.
	BaseURL string
	// APIKey is a key, sk_art_…. Calls go to the REST API unless Transport says otherwise.
	APIKey string
	// AccessToken is an OAuth access token, oat_…. Calls go to the MCP endpoint.
	AccessToken string
	// OAuth renews the access token when it expires or is refused; with it, AccessToken may be empty.
	OAuth *OAuth
	// ActAs is who a key with delegation acts for. Set it from your own code, never from a model's arguments.
	ActAs *ActAs
	// ClientName is what the audit log records as making the calls.
	ClientName string
	// Transport is TransportREST or TransportMCP; empty picks REST for a key and MCP for a token.
	Transport Transport
	// Retry is nil for DefaultRetryPolicy; &RetryPolicy{} retries nothing.
	Retry *RetryPolicy
	// Timeout bounds one attempt. Zero means two minutes, enough for a 25 MB publish.
	Timeout time.Duration
	// Limits is what a version may hold, checked before a publish is sent. Zero means DefaultLimits.
	Limits Limits
	// HTTPClient sends the requests. Nil means one that never follows a redirect, so a key goes nowhere else.
	HTTPClient *http.Client
}

// Client calls one String Artifacts instance as one key or token. It is safe for concurrent use.
type Client struct {
	opts      Options
	baseURL   string
	transport Transport
	retry     RetryPolicy
	timeout   time.Duration
	limits    Limits
	http      *http.Client
	nextID    *atomic.Int64
	// tokens is an OAuth connection's, shared by copies of the client; nil for an API key.
	tokens *tokenState
}

// tokenState shares one in-flight refresh, since a refresh token works once.
type tokenState struct {
	mu         sync.Mutex
	access     string
	refresh    string
	expiresAt  time.Time
	refreshing *tokenRefresh
}

type tokenRefresh struct {
	done chan struct{}
	err  error
}

// expire marks the access token for renewal, as the server refusing it shows it needs, unless another call has
// renewed it since sent went out. It reports whether it did.
func (s *tokenState) expire(sent string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.access != sent {
		return false
	}
	s.expiresAt = time.Unix(0, 0)
	return true
}

// current is the access token, and whether it needs renewing first.
func (s *tokenState) current() (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.access, s.access == "" || (!s.expiresAt.IsZero() && !time.Now().Before(s.expiresAt))
}

// MaxResponseBytes is the largest reply a client reads; a larger one is an ErrServer. The largest the service sends
// is a read, which carries at most 1 MB of text inline.
const MaxResponseBytes = 16 << 20

const userAgent = "string-artifacts-go/" + Version

// noRedirect keeps a request where it was sent, so a key goes nowhere else.
func noRedirect(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

// baseURLOf is an instance's app origin as calls are made to it, without a trailing slash.
func baseURLOf(raw string) (string, error) {
	base, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (base.Scheme != "https" && base.Scheme != "http") || base.Host == "" {
		return "", refused(ErrBadRequest, "BaseURL %q is not an http or https URL", raw)
	}
	return strings.TrimRight(base.Scheme+"://"+base.Host+base.Path, "/"), nil
}

// New checks opts and returns a client.
func New(opts Options) (*Client, error) {
	baseURL, err := baseURLOf(opts.BaseURL)
	if err != nil {
		return nil, err
	}
	oauth := opts.AccessToken != "" || opts.OAuth != nil
	if (opts.APIKey == "") == !oauth {
		return nil, refused(ErrBadRequest, "pass an APIKey, or an AccessToken or OAuth, not both")
	}
	transport := opts.Transport
	if transport == "" {
		transport = TransportREST
		if oauth {
			transport = TransportMCP
		}
	}
	if transport != TransportREST && transport != TransportMCP {
		return nil, refused(ErrBadRequest, "Transport must be rest or mcp, not %q", transport)
	}
	if oauth && transport == TransportREST {
		return nil, refused(ErrBadRequest, "an OAuth access token works only at /mcp; use TransportMCP")
	}
	if oauth && opts.ActAs != nil {
		return nil, refused(ErrBadRequest, "an OAuth connection acts only as the person who connected it, so it takes no ActAs")
	}
	c := &Client{
		opts:      opts,
		baseURL:   baseURL,
		transport: transport,
		retry:     DefaultRetryPolicy,
		timeout:   opts.Timeout,
		limits:    opts.Limits.orDefault(),
		http:      opts.HTTPClient,
		nextID:    &atomic.Int64{},
	}
	if opts.Retry != nil {
		c.retry = *opts.Retry
		if c.retry.BaseDelay <= 0 {
			c.retry.BaseDelay = DefaultRetryPolicy.BaseDelay
		}
		if c.retry.MaxDelay <= 0 {
			c.retry.MaxDelay = DefaultRetryPolicy.MaxDelay
		}
	}
	if opts.OAuth != nil {
		c.tokens = &tokenState{access: opts.AccessToken, refresh: opts.OAuth.RefreshToken}
	}
	if c.timeout <= 0 {
		c.timeout = 2 * time.Minute
	}
	if c.http == nil {
		c.http = &http.Client{CheckRedirect: noRedirect}
	}
	return c, nil
}

// ActingAs is the same client acting for another person, which needs a key that may act for people.
func (c *Client) ActingAs(email string) *Client {
	acting := *c
	acting.opts.ActAs = &ActAs{Email: email}
	return &acting
}

// BaseURL is the instance the client calls.
func (c *Client) BaseURL() string { return c.baseURL }

// Transport is where the client's calls go.
func (c *Client) Transport() Transport { return c.transport }

// call is one operation with its values: the path's, the tool arguments REST sends in its query, and the body,
// which MCP sends as the tool's arguments beside the other two. segments names the path values whose slashes REST
// keeps, such as a data file's path, and raw is a body REST sends as it is and MCP as base64 content.
type call struct {
	op       operation
	path     map[string]string
	segments []string
	params   map[string]any
	body     any
	raw      []byte
}

// prepared is a call as it goes out, serialized once however many times it is tried.
type prepared struct {
	method, target, contentType string
	payload                     []byte
}

var pathParameter = regexp.MustCompile(`\{(\w+)\}`)

func (c *Client) prepare(cl call) (prepared, error) {
	if c.transport == TransportMCP {
		payload, err := c.mcpMessage(cl)
		return prepared{method: http.MethodPost, target: c.baseURL + "/mcp", contentType: "application/json", payload: payload}, err
	}
	target := c.baseURL + pathParameter.ReplaceAllStringFunc(cl.op.path, func(name string) string {
		name = name[1 : len(name)-1]
		if !slices.Contains(cl.segments, name) {
			return url.PathEscape(cl.path[name])
		}
		parts := strings.Split(cl.path[name], "/")
		for i, part := range parts {
			parts[i] = url.PathEscape(part)
		}
		return strings.Join(parts, "/")
	})
	query, err := restQuery(cl)
	if err != nil {
		return prepared{}, err
	}
	if len(query) > 0 {
		target += "?" + query.Encode()
	}
	if cl.raw != nil {
		return prepared{method: cl.op.method, target: target, contentType: "application/octet-stream", payload: cl.raw}, nil
	}
	var payload []byte
	if cl.body != nil {
		if payload, err = json.Marshal(cl.body); err != nil {
			return prepared{}, err
		}
	}
	return prepared{method: cl.op.method, target: target, contentType: "application/json", payload: payload}, nil
}

// restQuery is a call's tool arguments under the names REST gives them, a nested one's fields each a parameter of
// its own, with the route's fixed ones.
func restQuery(cl call) (url.Values, error) {
	query := url.Values{}
	raw, err := json.Marshal(cl.params)
	if err != nil {
		return nil, err
	}
	var params map[string]any
	if err := json.Unmarshal(raw, &params); err != nil {
		return nil, err
	}
	set := func(name string, value any) {
		if rest, ok := cl.op.rename[name]; ok {
			name = rest
		}
		switch v := value.(type) {
		case string:
			query.Set(name, v)
		case float64:
			query.Set(name, strconv.FormatFloat(v, 'f', -1, 64))
		case bool:
			query.Set(name, strconv.FormatBool(v))
		}
	}
	for name, value := range params {
		if fields, ok := value.(map[string]any); ok {
			for field, inner := range fields {
				set(name+"."+field, inner)
			}
			continue
		}
		set(name, value)
	}
	for name, value := range cl.op.query {
		query.Set(name, value)
	}
	return query, nil
}

// mcpMessage is the tools/call request for a call: its body's fields, then the path's values and its arguments.
func (c *Client) mcpMessage(cl call) ([]byte, error) {
	args := map[string]json.RawMessage{}
	if cl.body != nil {
		raw, err := json.Marshal(cl.body)
		if err != nil {
			return nil, err
		}
		if err := json.Unmarshal(raw, &args); err != nil {
			return nil, err
		}
	}
	extra := map[string]any{}
	if cl.raw != nil {
		extra["content"], extra["encoding"] = base64.StdEncoding.EncodeToString(cl.raw), "base64"
	}
	for name, value := range cl.path {
		extra[name] = value
	}
	for name, value := range cl.op.args {
		extra[name] = value
	}
	for name, value := range cl.params {
		extra[name] = value
	}
	for name, value := range extra {
		raw, err := json.Marshal(value)
		if err != nil {
			return nil, err
		}
		args[name] = raw
	}
	return json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      c.nextID.Add(1),
		"method":  "tools/call",
		"params":  map[string]any{"name": cl.op.tool, "arguments": args},
	})
}

func (c *Client) do(ctx context.Context, cl call, out any) error {
	if c.opts.ActAs != nil && (c.opts.AccessToken != "" || c.opts.OAuth != nil) {
		return refused(ErrBadRequest, "an OAuth connection acts only as the person who connected it, so it takes no ActAs")
	}
	request, err := c.prepare(cl)
	if err != nil {
		return err
	}
	attempt, renewed := 0, false
	for {
		if c.tokens != nil {
			if token, stale := c.tokens.current(); stale {
				renewed = true
				if err := c.renew(ctx, token); err != nil {
					return err
				}
			}
		}
		sent := c.bearer()
		err := c.once(ctx, cl.op, request, out)
		if err == nil {
			return nil
		}
		// A token refused once is renewed and the call made again, which needs no retry: nothing was done. When another
		// call renewed it meanwhile, the new token is tried as it is.
		if c.tokens != nil && !renewed && errors.Is(err, ErrUnauthorized) {
			renewed = !c.tokens.expire(sent)
			continue
		}
		if err := c.backoff(ctx, err, cl.op.idempotent, attempt); err != nil {
			return err
		}
		attempt++
	}
}

// backoff waits before a failed call is tried again and returns nil, or returns the error to give up with.
func (c *Client) backoff(ctx context.Context, err error, idempotent bool, attempt int) error {
	delay, again := c.retryDelay(err, idempotent, attempt)
	if !again {
		return err
	}
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-timer.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (c *Client) retryDelay(err error, idempotent bool, attempt int) (time.Duration, bool) {
	var e *Error
	if attempt >= c.retry.MaxRetries || !errors.As(err, &e) {
		return 0, false
	}
	// A feature waiting on a migration answers 503 too, which no retry changes.
	lost := errors.Is(e, ErrConnection) || (e.Status == 500 || e.Status == 502 || e.Status == 503 || e.Status == 504) && e.Code != "not_enabled"
	limited := errors.Is(e, ErrRateLimited)
	if !limited && !(idempotent && lost) {
		return 0, false
	}
	if limited && e.retryAfterKnown {
		return e.RetryAfter, true
	}
	backoff := c.retry.MaxDelay
	if attempt < 63 && c.retry.BaseDelay <= c.retry.MaxDelay>>attempt {
		backoff = c.retry.BaseDelay << attempt
	}
	if jitter, err := rand.Int(rand.Reader, big.NewInt(int64(backoff/2)+1)); err == nil {
		return backoff/2 + time.Duration(jitter.Int64()), true
	}
	return backoff, true
}

func (c *Client) once(ctx context.Context, op operation, request prepared, out any) error {
	ctx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	req, err := c.newRequest(ctx, request)
	if err != nil {
		return err
	}
	resp, raw, err := c.send(req, MaxResponseBytes)
	if err != nil {
		return err
	}
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		return refusal(resp, raw)
	}
	if c.transport == TransportMCP {
		return decodeTool(resp, raw, op.tool, out)
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return &Error{Status: resp.StatusCode, kind: ErrServer, Message: fmt.Sprintf("the %s reply does not decode: %v", op.tool, err), Err: err}
	}
	return nil
}

func (c *Client) newRequest(ctx context.Context, request prepared) (*http.Request, error) {
	var body io.Reader
	if request.payload != nil {
		body = bytes.NewReader(request.payload)
	}
	req, err := http.NewRequestWithContext(ctx, request.method, request.target, body)
	if err != nil {
		return nil, err
	}
	if request.payload != nil {
		req.Header.Set("Content-Type", request.contentType)
	}
	req.Header.Set("Accept", "application/json")
	if c.transport == TransportMCP {
		req.Header.Set("Accept", "application/json, text/event-stream")
	}
	req.Header.Set("User-Agent", userAgent)
	req.Header.Set("Authorization", "Bearer "+c.bearer())
	if act := c.opts.ActAs; act != nil {
		req.Header.Set("X-Act-As", act.Email)
	}
	if c.opts.ClientName != "" {
		req.Header.Set("X-Client-Name", c.opts.ClientName)
	}
	return req, nil
}

func (c *Client) bearer() string {
	if c.tokens == nil {
		return c.opts.APIKey + c.opts.AccessToken
	}
	token, _ := c.tokens.current()
	return token
}

// renew shares a refresh independent of callers' cancellation so a rotated token is always saved.
func (c *Client) renew(ctx context.Context, stale string) error {
	s := c.tokens
	s.mu.Lock()
	if s.access != stale && s.access != "" && (s.expiresAt.IsZero() || time.Now().Before(s.expiresAt)) {
		s.mu.Unlock()
		return nil
	}
	flight := s.refreshing
	if flight == nil {
		flight = &tokenRefresh{done: make(chan struct{})}
		s.refreshing = flight
		refreshToken := s.refresh
		go func() {
			tokens, err := c.refresh(context.WithoutCancel(ctx), refreshToken)
			if err == nil && c.opts.OAuth.OnTokens != nil {
				c.opts.OAuth.OnTokens(*tokens)
			}
			s.mu.Lock()
			flight.err = err
			s.refreshing = nil
			close(flight.done)
			s.mu.Unlock()
		}()
	}
	s.mu.Unlock()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-flight.done:
		return flight.err
	}
}

func (c *Client) refresh(ctx context.Context, refreshToken string) (*OAuthTokens, error) {
	ctx, cancel := context.WithTimeout(ctx, min(c.timeout, 20*time.Second))
	defer cancel()
	tokens, err := renewTokens(ctx, c.http, cmp.Or(c.opts.OAuth.TokenURL, c.baseURL+"/oauth/token"), c.opts.OAuth.ClientID, refreshToken)
	if err != nil {
		return nil, err
	}
	s := c.tokens
	s.mu.Lock()
	defer s.mu.Unlock()
	s.access = tokens.AccessToken
	if tokens.RefreshToken != "" {
		s.refresh = tokens.RefreshToken
	}
	s.expiresAt = time.Time{}
	if !tokens.ExpiresAt.IsZero() {
		// Renewed half a minute early, so a call never sets out with a token about to lapse.
		s.expiresAt = tokens.ExpiresAt.Add(-30 * time.Second)
	}
	return &tokens.OAuthTokens, nil
}

func (c *Client) send(req *http.Request, limit int64) (*http.Response, []byte, error) {
	return roundTrip(c.http, req, limit)
}

// roundTrip makes one request and reads its reply, of at most limit bytes, which a connection failure, a timeout or
// a larger reply leaves without.
func roundTrip(client *http.Client, req *http.Request, limit int64) (*http.Response, []byte, error) {
	from := req.URL.Scheme + "://" + req.URL.Host
	resp, err := client.Do(req)
	if err != nil {
		if ctxErr := req.Context().Err(); ctxErr != nil && !errors.Is(ctxErr, context.DeadlineExceeded) {
			return nil, nil, ctxErr
		}
		return nil, nil, &Error{kind: ErrConnection, Message: fmt.Sprintf("no answer from %s: %v", from, err), Err: err}
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return nil, nil, &Error{kind: ErrConnection, Message: fmt.Sprintf("no answer from %s: %v", from, err), Err: err}
	}
	if int64(len(raw)) > limit {
		return nil, nil, &Error{Status: resp.StatusCode, kind: ErrServer, Message: fmt.Sprintf("the reply is larger than %d bytes", limit)}
	}
	return resp, raw, nil
}

// refusal is the typed error for a reply that is not a success.
func refusal(resp *http.Response, raw []byte) *Error {
	var body struct {
		Error errorBody `json:"error"`
	}
	if json.Unmarshal(raw, &body) != nil || body.Error.Message == "" {
		body.Error.Message = snippet(raw)
	}
	e := errorFor(resp.StatusCode, body.Error)
	if after, known := retryAfter(resp.Header.Get("Retry-After")); known {
		e.RetryAfter, e.retryAfterKnown = after, true
	}
	return e
}

// snippet is the start of a reply that is not the JSON expected, such as a proxy's error page, short enough to show.
func snippet(raw []byte) string {
	text := strings.TrimSpace(string(raw))
	if runes := []rune(text); len(runes) > 200 {
		return string(runes[:200]) + "…"
	}
	return text
}

// retryAfter reads Retry-After, in seconds or as an HTTP date, and whether there was one.
func retryAfter(header string) (time.Duration, bool) {
	if seconds, err := strconv.Atoi(strings.TrimSpace(header)); err == nil {
		return max(0, time.Duration(seconds)*time.Second), true
	}
	if at, err := http.ParseTime(header); err == nil {
		return max(0, time.Until(at)), true
	}
	return 0, false
}

// decodeTool reads a tools/call reply: the tool's structured result into out, or its refusal as the typed error.
func decodeTool(resp *http.Response, raw []byte, tool string, out any) error {
	var reply struct {
		Result *struct {
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
			StructuredContent json.RawMessage `json:"structuredContent"`
			IsError           bool            `json:"isError"`
		} `json:"result"`
		Error *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(raw, &reply); err != nil {
		return &Error{Status: resp.StatusCode, kind: ErrServer, Message: "the reply is not JSON-RPC", Err: err}
	}
	switch {
	case reply.Error != nil:
		return &Error{Status: http.StatusBadRequest, kind: ErrBadRequest, Message: reply.Error.Message}
	case reply.Result == nil:
		return &Error{Status: resp.StatusCode, kind: ErrServer, Message: "the JSON-RPC reply has neither a result nor an error"}
	case reply.Result.IsError:
		var structured struct {
			Error errorBody `json:"error"`
		}
		_ = json.Unmarshal(reply.Result.StructuredContent, &structured)
		if structured.Error.Message == "" {
			for _, part := range reply.Result.Content {
				structured.Error.Message += part.Text
			}
		}
		status := structured.Error.Status
		if status == 0 {
			status = http.StatusBadRequest
		}
		return errorFor(status, structured.Error)
	}
	if err := json.Unmarshal(reply.Result.StructuredContent, out); err != nil {
		return &Error{Status: resp.StatusCode, kind: ErrServer, Message: fmt.Sprintf("the %s result does not decode: %v", tool, err), Err: err}
	}
	return nil
}
