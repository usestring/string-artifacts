package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"time"
)

// The profiles file holds keys and tokens, so it is its owner's alone: 0600 in a 0700 directory. Every change takes
// the lock file beside it, reads the file again and replaces it whole, so two commands never lose each other's
// writes, and a refresh token, which works once, is never used by two of them.
const (
	configFile = "config.json"
	lockFile   = "config.lock"
	// A lock older than this was left by a command that died.
	staleLock = 2 * time.Minute
	lockWait  = 30 * time.Second
)

type config struct {
	DefaultProfile string              `json:"default_profile,omitempty"`
	Profiles       map[string]*profile `json:"profiles"`
}

// profile is one server and how to call it: an API key, or an OAuth connection made in the browser.
type profile struct {
	Server string     `json:"server"`
	Key    string     `json:"key,omitempty"`
	OAuth  *oauthAuth `json:"oauth,omitempty"`
	// Name and Email are whom it signed in as, for showing.
	Name       string `json:"name,omitempty"`
	Email      string `json:"email,omitempty"`
	SignedInAt string `json:"signed_in_at,omitempty"`
}

type oauthAuth struct {
	ClientID     string `json:"client_id"`
	AccessToken  string `json:"access_token"`
	RefreshToken string `json:"refresh_token"`
	// ExpiresAt is when the access token stops working; empty when the server did not say.
	ExpiresAt string `json:"expires_at,omitempty"`
	Scope     string `json:"scope,omitempty"`
}

func (p *profile) auth() string {
	if p.OAuth != nil {
		return "browser"
	}
	return "key"
}

// store is the directory the profiles file lives in.
type store struct{ dir string }

func (a *app) store() (*store, error) {
	if dir := a.env.Getenv("ARTIFACTS_CONFIG_DIR"); dir != "" {
		return &store{dir}, nil
	}
	base, err := os.UserConfigDir()
	if err != nil {
		return nil, fmt.Errorf("find where to keep profiles: %w; set ARTIFACTS_CONFIG_DIR, or ARTIFACTS_URL and ARTIFACTS_KEY", err)
	}
	return &store{filepath.Join(base, "string-artifacts")}, nil
}

func (s *store) path() string { return filepath.Join(s.dir, configFile) }

// load reads the profiles; no file is no profiles.
func (s *store) load() (*config, error) {
	cfg := &config{Profiles: map[string]*profile{}}
	raw, err := os.ReadFile(s.path())
	if errors.Is(err, fs.ErrNotExist) {
		return cfg, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(raw, cfg); err != nil {
		return nil, fmt.Errorf("%s is not valid JSON: %w", s.path(), err)
	}
	if cfg.Profiles == nil {
		cfg.Profiles = map[string]*profile{}
	}
	return cfg, nil
}

// update changes the profiles under the lock, from what the file holds now.
func (s *store) update(change func(*config) error) error {
	unlock, err := s.lock()
	if err != nil {
		return err
	}
	defer unlock()
	cfg, err := s.load()
	if err != nil {
		return err
	}
	if err := change(cfg); err != nil {
		return err
	}
	return s.save(cfg)
}

func (s *store) save(cfg *config) error { return writeJSON(s.path(), cfg) }

// writeJSON replaces the file at path whole, so a reader never sees half of it. CreateTemp makes it 0600.
func writeJSON(path string, value any) error {
	raw, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	temp, err := os.CreateTemp(filepath.Dir(path), filepath.Base(path)+".*")
	if err != nil {
		return err
	}
	defer os.Remove(temp.Name())
	if _, err := temp.Write(append(raw, '\n')); err != nil {
		temp.Close()
		return err
	}
	if err := temp.Close(); err != nil {
		return err
	}
	return replace(temp.Name(), path)
}

// replace renames from over to. Windows refuses while another command reads to, which it stops doing a moment later.
func replace(from, to string) error {
	for attempt := 0; ; attempt++ {
		err := os.Rename(from, to)
		if err == nil || runtime.GOOS != "windows" || attempt == 40 {
			return err
		}
		time.Sleep(25 * time.Millisecond)
	}
}

func (s *store) lock() (func(), error) {
	if err := os.MkdirAll(s.dir, 0o700); err != nil {
		return nil, err
	}
	return takeLock(filepath.Join(s.dir, lockFile))
}

// takeLock makes the lock file at path, waiting for another command to let it go, and returns what lets it go. A held
// lock is kept fresh, so only one a command that died left behind goes stale, however long the command runs.
func takeLock(path string) (func(), error) {
	deadline := time.Now().Add(lockWait)
	for {
		file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if err == nil {
			mine := fmt.Sprintf("%d %d\n", os.Getpid(), time.Now().UnixNano())
			_, err = file.WriteString(mine)
			file.Close()
			if err != nil {
				os.Remove(path)
				return nil, err
			}
			ours := func() bool {
				held, err := os.ReadFile(path)
				return err == nil && string(held) == mine
			}
			stop := make(chan struct{})
			go func() {
				ticker := time.NewTicker(staleLock / 4)
				defer ticker.Stop()
				for {
					select {
					case <-stop:
						return
					case now := <-ticker.C:
						if ours() {
							_ = os.Chtimes(path, now, now)
						}
					}
				}
			}()
			return func() {
				close(stop)
				if ours() {
					os.Remove(path)
				}
			}, nil
		}
		if !errors.Is(err, fs.ErrExist) {
			return nil, err
		}
		if info, err := os.Stat(path); err == nil && time.Since(info.ModTime()) > staleLock {
			os.Remove(path)
			continue
		}
		if time.Now().After(deadline) {
			return nil, fmt.Errorf("another artifacts command holds %s; if none is running, delete it", path)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// profileName is the profile a run uses: --profile, then ARTIFACTS_PROFILE, then the default, then "default".
func (a *app) profileName(cfg *config) string {
	switch {
	case a.profile != "":
		return a.profile
	case a.env.Getenv("ARTIFACTS_PROFILE") != "":
		return a.env.Getenv("ARTIFACTS_PROFILE")
	case cfg != nil && cfg.DefaultProfile != "":
		return cfg.DefaultProfile
	}
	return "default"
}
