package cli

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"slices"
	"strings"
	"time"

	artifacts "github.com/usestring/string-artifacts/sdks/go"
)

// loginWait is how long a sign-in in the browser may take.
const loginWait = 10 * time.Minute

func (a *app) login(args []string) error {
	fs := a.flags("login", "[--server URL] [--key] [--no-browser]", "Sign in to a String Artifacts server, in the browser or with an API key")
	server := fs.String("server", "", "the server's address, such as https://artifacts.example.com (default: ARTIFACTS_URL, or the profile's)")
	withKey := fs.Bool("key", false, "sign in with an API key, read from stdin, instead of in the browser: for CI")
	noBrowser := fs.Bool("no-browser", false, "print the sign-in address instead of opening it, for a machine whose browser is elsewhere")
	readOnly := fs.Bool("read-only", false, "ask the browser sign-in for a connection that only reads")
	if _, err := parse(fs, args, 0, 0, "no arguments"); err != nil {
		return err
	}
	s, err := a.store()
	if err != nil {
		return err
	}
	cfg, err := s.load()
	if err != nil {
		return err
	}
	name := a.profileName(cfg)
	base := strings.TrimSpace(*server)
	if base == "" {
		base = a.env.Getenv("ARTIFACTS_URL")
	}
	if base == "" && cfg.Profiles[name] != nil {
		base = cfg.Profiles[name].Server
	}
	if base == "" {
		return usagef("name the server: artifacts login --server https://artifacts.example.com")
	}
	var p *profile
	if *withKey {
		p, err = a.keyLogin(base)
	} else {
		p, err = a.browserLogin(base, *noBrowser, *readOnly)
	}
	if err != nil {
		return err
	}
	var previous *profile
	err = s.update(func(cfg *config) error {
		previous = cfg.Profiles[name]
		cfg.Profiles[name] = p
		if cfg.DefaultProfile == "" {
			cfg.DefaultProfile = name
		}
		return nil
	})
	if err != nil {
		return err
	}
	// The connection this profile held before is no one's now, so it is ended rather than left to expire.
	if previous != nil && previous.OAuth != nil {
		_ = artifacts.RevokeLogin(a.ctx, previous.Server, previous.OAuth.ClientID, previous.OAuth.RefreshToken, nil)
	}
	result := map[string]any{"profile": name, "server": p.Server, "auth": p.auth(), "name": p.Name, "email": p.Email}
	return a.print(result, func(w io.Writer) {
		fmt.Fprintf(w, "Signed in to %s as %s (profile %s).\n", p.Server, who(p.Name, p.Email), name)
	})
}

func who(name, email string) string {
	switch {
	case name != "" && email != "" && name != email:
		return fmt.Sprintf("%s <%s>", name, email)
	case email != "":
		return email
	}
	return name
}

// readLine reads one line from stdin: hidden as a person types it when secret, and as it comes from a pipe otherwise.
func (a *app) readLine(prompt string, secret bool) (string, error) {
	if a.env.Interactive && secret && a.env.ReadSecret != nil {
		return a.env.ReadSecret(prompt)
	}
	if a.env.Interactive {
		fmt.Fprint(a.env.Stderr, prompt)
	}
	line, err := bufio.NewReader(a.env.Stdin).ReadString('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return "", err
	}
	return strings.TrimSpace(line), nil
}

func (a *app) keyLogin(server string) (*profile, error) {
	key, err := a.readLine("API key: ", true)
	if err != nil {
		return nil, err
	}
	if key == "" {
		return nil, usagef("artifacts login --key reads the key from stdin, such as: artifacts login --key < key.txt")
	}
	client, err := a.keyClient(server, key)
	if err != nil {
		return nil, err
	}
	me, err := client.Whoami(a.ctx)
	if err != nil {
		return nil, err
	}
	return &profile{Server: client.BaseURL(), Key: key, Name: me.Name, Email: deref(me.Email), SignedInAt: now()}, nil
}

func (a *app) browserLogin(server string, noBrowser, readOnly bool) (*profile, error) {
	ctx, cancel := context.WithTimeout(a.ctx, loginWait)
	defer cancel()
	host, _ := os.Hostname()
	clientName := "artifacts CLI"
	if host != "" {
		clientName += " on " + host
	}
	login, err := artifacts.StartLogin(ctx, artifacts.LoginOptions{BaseURL: server, ClientName: clientName, ReadOnly: readOnly})
	if err != nil {
		return nil, err
	}
	defer login.Close()
	a.note("Sign in and allow the connection at:\n\n  %s\n", login.URL)
	a.note("Choose Me to publish as yourself, or a new agent that holds only the roles you give it.")
	opened := false
	if !noBrowser {
		opened = a.openBrowser(login.URL) == nil
	}
	if !opened {
		a.note("Open that address in a browser. If it ends on a page that does not load, paste that page's address here.")
	}
	tokens, err := a.waitForLogin(ctx, login, !opened)
	if err != nil {
		return nil, err
	}
	client, err := artifacts.New(artifacts.Options{BaseURL: server, AccessToken: tokens.AccessToken, ClientName: a.clientName()})
	if err != nil {
		return nil, err
	}
	me, err := client.Whoami(ctx)
	if err != nil {
		return nil, err
	}
	return &profile{Server: client.BaseURL(), OAuth: stored(tokens, ""), Name: me.Name, Email: deref(me.Email), SignedInAt: now()}, nil
}

// waitForLogin waits for the browser to come back, or, when pasting is offered, for the address a person pastes; one
// that is not this sign-in's is said so, and the wait goes on.
func (a *app) waitForLogin(ctx context.Context, login *artifacts.Login, paste bool) (*artifacts.LoginTokens, error) {
	if !paste || !a.env.Interactive {
		return login.Wait(ctx)
	}
	pasted := make(chan string)
	go func() {
		for {
			line, err := a.readLine("", false)
			if err != nil {
				return
			}
			if line == "" {
				continue
			}
			select {
			case pasted <- line:
			case <-ctx.Done():
				return
			}
		}
	}()
	done := make(chan struct{})
	var tokens *artifacts.LoginTokens
	var err error
	go func() {
		tokens, err = login.Wait(ctx)
		close(done)
	}()
	for {
		select {
		case <-done:
			return tokens, err
		case line := <-pasted:
			finished, err := login.Finish(ctx, line)
			if !errors.Is(err, artifacts.ErrNotThisSignIn) {
				return finished, err
			}
			a.note("That is not the address this sign-in ended on. Paste the one the browser shows after you allow the connection.")
		}
	}
}

func (a *app) logout(args []string) error {
	fs := a.flags("logout", "[--revoke]", "Sign out: forget this profile and end its browser connection")
	revoke := fs.Bool("revoke", false, "also revoke a profile's API key on the server, for every place that uses it")
	if _, err := parse(fs, args, 0, 0, "no arguments"); err != nil {
		return err
	}
	s, err := a.store()
	if err != nil {
		return err
	}
	cfg, err := s.load()
	if err != nil {
		return err
	}
	name := a.profileName(cfg)
	p := cfg.Profiles[name]
	if p == nil {
		return signInError{fmt.Sprintf("there is no profile %q to sign out of", name)}
	}
	revoked := false
	switch {
	case p.OAuth != nil:
		// A connection made in the browser is this profile's alone, so signing out ends it.
		if err := artifacts.RevokeLogin(a.ctx, p.Server, p.OAuth.ClientID, p.OAuth.RefreshToken, nil); err != nil {
			a.note("Could not end the connection on %s (%v); it ends when it expires, or revoke it on the Agents page.", p.Server, err)
		} else {
			revoked = true
		}
	case *revoke:
		// Signing out goes ahead: the key can still be revoked on the Agents page.
		if revoked, err = a.revokeOwnKey(p); err != nil {
			a.note("Could not revoke the key on %s (%v); revoke it on the Agents page.", p.Server, strings.TrimPrefix(err.Error(), "string artifacts: "))
		}
	}
	err = s.update(func(cfg *config) error {
		delete(cfg.Profiles, name)
		if cfg.DefaultProfile == name {
			cfg.DefaultProfile = ""
		}
		return nil
	})
	if err != nil {
		return err
	}
	return a.print(map[string]any{"profile": name, "server": p.Server, "revoked": revoked}, func(w io.Writer) {
		fmt.Fprintf(w, "Signed out of %s (profile %s).\n", p.Server, name)
	})
}

// revokeOwnKey revokes the key a profile holds, which list_keys marks as the current one.
func (a *app) revokeOwnKey(p *profile) (bool, error) {
	client, err := a.keyClient(p.Server, p.Key)
	if err != nil {
		return false, err
	}
	keys, err := client.ListKeys(a.ctx, artifacts.ListKeysParams{})
	if err != nil {
		return false, err
	}
	for _, key := range keys.Keys {
		if key.Current {
			_, err := client.RevokeKey(a.ctx, key.ID)
			return err == nil, err
		}
	}
	return false, nil
}

func (a *app) whoami(args []string) error {
	fs := a.flags("whoami", "", "Show who this profile acts as, its role, and what its key may do")
	if _, err := parse(fs, args, 0, 0, "no arguments"); err != nil {
		return err
	}
	s, err := a.connect()
	if err != nil {
		return err
	}
	me, err := s.client.Whoami(a.ctx)
	if err != nil {
		return err
	}
	result := map[string]any{"server": s.server, "profile": s.profile, "auth": s.auth, "whoami": me}
	return a.print(result, func(w io.Writer) {
		fmt.Fprintf(w, "%s on %s", who(me.Name, deref(me.Email)), s.server)
		if s.profile != "" {
			fmt.Fprintf(w, " (profile %s)", s.profile)
		}
		fmt.Fprintf(w, "\nRole: %s. Key: %s", me.Role, me.Scope)
		if me.Restrictions != nil && me.Restrictions.Tools != nil {
			fmt.Fprintf(w, ", limited to %d tools", len(me.Restrictions.Tools))
		}
		if me.Restrictions != nil && me.Restrictions.MaxVisibility != nil {
			fmt.Fprintf(w, ", pages up to %s", *me.Restrictions.MaxVisibility)
		}
		if me.Restrictions != nil && me.Restrictions.Projects != nil {
			fmt.Fprintf(w, ", %d projects", len(me.Restrictions.Projects))
		}
		fmt.Fprintln(w, ".")
		if me.ActingThrough != nil {
			fmt.Fprintf(w, "Acting through %s.\n", *me.ActingThrough)
		}
	})
}

func (a *app) profiles(args []string) error {
	fs := a.flags("profiles", "[use NAME]", "List profiles, or pick the one used by default")
	rest, err := parse(fs, args, 0, 2, "nothing, or use NAME")
	if err != nil {
		return err
	}
	s, err := a.store()
	if err != nil {
		return err
	}
	if len(rest) > 0 {
		if rest[0] != "use" || len(rest) != 2 {
			return usagef("artifacts profiles takes nothing, or use NAME")
		}
		err := s.update(func(cfg *config) error {
			if cfg.Profiles[rest[1]] == nil {
				return signInError{fmt.Sprintf("there is no profile %q; sign in with artifacts login --profile %s", rest[1], rest[1])}
			}
			cfg.DefaultProfile = rest[1]
			return nil
		})
		if err != nil {
			return err
		}
		return a.print(map[string]string{"default_profile": rest[1]}, func(w io.Writer) { fmt.Fprintf(w, "Profile %s is the default now.\n", rest[1]) })
	}
	cfg, err := s.load()
	if err != nil {
		return err
	}
	type listed struct {
		Name    string `json:"name"`
		Server  string `json:"server"`
		Auth    string `json:"auth"`
		User    string `json:"user"`
		Default bool   `json:"default"`
	}
	chosen := a.profileName(cfg)
	result := []listed{}
	for _, name := range slices.Sorted(maps.Keys(cfg.Profiles)) {
		p := cfg.Profiles[name]
		result = append(result, listed{name, p.Server, p.auth(), who(p.Name, p.Email), name == chosen})
	}
	return a.print(map[string]any{"profiles": result}, func(w io.Writer) {
		if len(result) == 0 {
			fmt.Fprintln(w, "No profiles yet; sign in with artifacts login --server URL.")
		}
		table := newTable(w, "", "PROFILE", "SERVER", "SIGNED IN AS", "WITH")
		for _, p := range result {
			mark := ""
			if p.Default {
				mark = "*"
			}
			table.row(mark, p.Name, p.Server, p.User, p.Auth)
		}
		table.flush()
	})
}

func deref(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}

func now() string { return time.Now().UTC().Format(time.RFC3339) }
