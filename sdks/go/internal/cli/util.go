package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os/exec"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"text/tabwriter"
	"time"
)

type table struct{ w *tabwriter.Writer }

func newTable(w io.Writer, header ...string) *table {
	t := &table{tabwriter.NewWriter(w, 0, 0, 2, ' ', 0)}
	t.row(header...)
	return t
}

func (t *table) row(cells ...string) { fmt.Fprintln(t.w, strings.Join(cells, "\t")) }

func (t *table) flush() { _ = t.w.Flush() }

// openBrowser opens an http or https address in the person's browser.
func (a *app) openBrowser(address string) error {
	parsed, err := url.Parse(address)
	if err != nil || (parsed.Scheme != "https" && parsed.Scheme != "http") {
		return fmt.Errorf("not opening %q: only http and https addresses open in the browser", address)
	}
	if a.env.OpenBrowser != nil {
		return a.env.OpenBrowser(address)
	}
	var command *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		command = exec.Command("open", address)
	case "windows":
		command = exec.Command("rundll32", "url.dll,FileProtocolHandler", address)
	default:
		// Without a display xdg-open starts and then fails, which would read as the page opening.
		if a.env.Getenv("DISPLAY") == "" && a.env.Getenv("WAYLAND_DISPLAY") == "" {
			return errors.New("no display to open a browser on")
		}
		command = exec.Command("xdg-open", address)
	}
	return command.Start()
}

var artifactID = regexp.MustCompile(`^art_[\w-]+$`)

// artifactRef is an artifact named by its id or its address, with the version an @ or a ?v= names: art_x, art_x@3,
// or https://artifacts.example.com/a/art_x?v=3. Zero is no version.
func artifactRef(ref string) (string, int, error) {
	id, version := ref, 0
	if parsed, err := url.Parse(ref); err == nil && parsed.Scheme != "" && parsed.Host != "" {
		id = parsed.Path[strings.LastIndex(parsed.Path, "/")+1:]
		if v := parsed.Query().Get("v"); v != "" {
			ref = id + "@" + v
		} else {
			ref = id
		}
	}
	if at := strings.LastIndex(ref, "@"); at >= 0 {
		n, err := strconv.Atoi(ref[at+1:])
		if err != nil || n < 1 {
			return "", 0, usagef("%q: a version after @ is a whole number from 1", ref)
		}
		id, version = ref[:at], n
	} else {
		id = ref
	}
	if !artifactID.MatchString(id) {
		return "", 0, usagef("%q is not an artifact id (art_…) or its address", ref)
	}
	return id, version, nil
}

var span = regexp.MustCompile(`^(\d+)([mhdw])$`)

// when reads a time to stop at: a span from now (30m, 12h, 7d, 2w), a date (2026-12-31, the end of that day in
// UTC), or an RFC 3339 time. It returns it as RFC 3339, or "" for "".
func when(value string, now time.Time) (string, error) {
	if value == "" {
		return "", nil
	}
	at, err := time.Time{}, error(nil)
	if match := span.FindStringSubmatch(value); match != nil {
		n, err := strconv.Atoi(match[1])
		unit := map[string]time.Duration{"m": time.Minute, "h": time.Hour, "d": 24 * time.Hour, "w": 7 * 24 * time.Hour}[match[2]]
		if err != nil || n == 0 || time.Duration(n) > 100*365*24*time.Hour/unit {
			return "", usagef("%q is not a span from now of up to 100 years", value)
		}
		at = now.Add(time.Duration(n) * unit)
	} else if day, dayErr := time.Parse(time.DateOnly, value); dayErr == nil {
		at = day.Add(24*time.Hour - time.Second)
	} else if at, err = time.Parse(time.RFC3339, value); err != nil {
		return "", usagef("%q is not a time: use a span such as 7d, 12h or 30m, a date such as 2026-12-31, or 2026-12-31T17:00:00Z", value)
	}
	if !at.After(now) {
		return "", usagef("%q is in the past", value)
	}
	return at.UTC().Format(time.RFC3339), nil
}

// stamp shows an RFC 3339 time to the minute, in UTC.
func stamp(value string) string {
	at, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		return value
	}
	return at.UTC().Format("2006-01-02 15:04")
}

var notSlug = regexp.MustCompile(`[^a-z0-9]+`)

// slug is a folder name for a title: lowercase letters and digits joined by hyphens.
func slug(title string) string {
	s := strings.Trim(notSlug.ReplaceAllString(strings.ToLower(title), "-"), "-")
	if len(s) > 60 {
		s = strings.TrimRight(s[:60], "-")
	}
	return s
}

// each runs do for 0 to n-1, at most workers at a time, and returns the first error, which stops the rest.
func each(ctx context.Context, n, workers int, do func(ctx context.Context, i int) error) error {
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	slots := make(chan struct{}, workers)
	var wg sync.WaitGroup
	for i := range n {
		select {
		case slots <- struct{}{}:
		case <-ctx.Done():
		}
		if ctx.Err() != nil {
			break
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer func() { <-slots }()
			if err := do(ctx, i); err != nil {
				cancel(err)
			}
		}()
	}
	wg.Wait()
	return context.Cause(ctx)
}

// list is a flag that may be given more than once, each value comma-separated or not.
type list []string

func (l *list) String() string { return strings.Join(*l, ",") }

func (l *list) Set(value string) error {
	for _, part := range strings.Split(value, ",") {
		if part = strings.TrimSpace(part); part != "" {
			*l = append(*l, part)
		}
	}
	return nil
}
