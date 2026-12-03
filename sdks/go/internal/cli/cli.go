// Package cli is the artifacts command: String Artifacts from a terminal, for people, agents and CI, on the Go SDK.
package cli

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"slices"
	"strings"

	artifacts "github.com/usestring/string-artifacts/sdks/go"
)

// Env is what the command runs with, so tests can give it their own.
type Env struct {
	Args           []string
	Stdin          io.Reader
	Stdout, Stderr io.Writer
	Getenv         func(string) string
	// Interactive reports whether a person types at stdin.
	Interactive bool
	// OpenBrowser opens a page in the person's browser; nil uses the system's.
	OpenBrowser func(url string) error
	// ReadSecret reads a line a person types without echoing it; nil reads it as it is.
	ReadSecret func(prompt string) (string, error)
	Version    string
}

// The exit statuses, which tell a script what went wrong without reading the message.
const (
	exitOK           = 0
	exitFailure      = 1
	exitUsage        = 2
	exitUnauthorized = 3
	exitForbidden    = 4
	exitNotFound     = 5
	exitConflict     = 6
)

// usageError is a command used wrongly: a missing argument or a flag it does not take.
type usageError struct{ message string }

func (e usageError) Error() string { return e.message }

func usagef(format string, args ...any) error { return usageError{fmt.Sprintf(format, args...)} }

// reported is how a command failed after writing a result that says what went wrong, such as sync's conflicts:
// --json writes nothing more.
type reported struct {
	message string
	code    int
	kind    string
}

func (e reported) Error() string { return e.message }

type command struct {
	name, summary string
	run           func(a *app, args []string) error
}

var commands []command

func init() {
	commands = []command{
		{"login", "Sign in, in the browser or with an API key", (*app).login},
		{"logout", "Sign out and forget this profile's key or connection", (*app).logout},
		{"whoami", "Show who this profile acts as, its role and what its key may do", (*app).whoami},
		{"profiles", "List profiles, or pick the one used by default", (*app).profiles},
		{"publish", "Publish a page or a folder, or a new version of one", (*app).publish},
		{"import", "Publish a copy of a public page from its address", (*app).importURL},
		{"list", "List artifacts", (*app).list},
		{"open", "Open an artifact in the browser", (*app).open},
		{"pull", "Download every file of a version", (*app).pull},
		{"versions", "List an artifact's versions", (*app).versions},
		{"diff", "Show what changed between two versions", (*app).diff},
		{"delete", "Move an artifact to the trash, or delete it for good", (*app).delete},
		{"restore", "Bring an artifact back from the trash", (*app).restore},
		{"share", "Make a public link to an artifact", (*app).share},
		{"revoke", "Turn a share link off for good", (*app).revoke},
		{"sync", "Sync a folder with a project, both ways", (*app).sync},
		{"keys", "Manage API keys for scripts, CI and agents", (*app).keys},
		{"projects", "List or create projects", (*app).projects},
		{"version", "Print the version", (*app).version},
	}
}

// app is one run of the command.
type app struct {
	ctx     context.Context
	env     Env
	json    bool
	profile string
	session *session
}

// Main runs the command and returns its exit status.
func Main(ctx context.Context, env Env) int {
	a := &app{ctx: ctx, env: env}
	args := env.Args
	if len(args) == 0 || args[0] == "help" || args[0] == "--help" || args[0] == "-h" {
		if len(args) > 1 {
			if c := find(args[1]); c != nil {
				return a.fail(c.run(a, []string{"--help"}))
			}
		}
		a.usage(env.Stdout)
		return exitOK
	}
	if args[0] == "--version" {
		args = []string{"version"}
	}
	c := find(args[0])
	if c == nil {
		a.usage(env.Stderr)
		return a.fail(usagef("there is no command %q", args[0]))
	}
	return a.fail(c.run(a, args[1:]))
}

func find(name string) *command {
	for i := range commands {
		if commands[i].name == name {
			return &commands[i]
		}
	}
	return nil
}

func (a *app) usage(w io.Writer) {
	fmt.Fprintf(w, "artifacts: String Artifacts from a terminal\n\nUsage: artifacts <command> [flags]\n\n")
	for _, c := range commands {
		fmt.Fprintf(w, "  %-9s %s\n", c.name, c.summary)
	}
	fmt.Fprintf(w, "\nEvery command takes --json for one JSON value on stdout, and --profile to pick a profile.\n")
	fmt.Fprintf(w, "Exit status: 0 ok, 1 failed, 2 usage, 3 not signed in, 4 forbidden, 5 not found, 6 conflict.\n")
	fmt.Fprintf(w, "Run artifacts help <command> for its flags.\n")
}

// flags is a command's flag set, with the flags every command takes.
func (a *app) flags(name, args, summary string) *flag.FlagSet {
	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.BoolVar(&a.json, "json", a.json, "print one JSON value on stdout, for scripts and agents")
	fs.StringVar(&a.profile, "profile", a.profile, "the profile to use (default: the one profiles use picked)")
	fs.Usage = func() {
		w := a.env.Stdout
		fmt.Fprintf(w, "%s\n\nUsage: artifacts %s %s\n\nFlags:\n", summary, name, args)
		fs.SetOutput(w)
		fs.PrintDefaults()
		fs.SetOutput(io.Discard)
	}
	return fs
}

// parse reads flags wherever they come among the arguments, as people type them, and returns the rest, of which
// there must be from least to most, as what says; -- ends the flags. --help prints the command's usage and ends the run.
func parse(fs *flag.FlagSet, args []string, least, most int, what string) ([]string, error) {
	var positional, rest []string
	if i := slices.Index(args, "--"); i >= 0 {
		args, rest = args[:i], args[i+1:]
	}
	for {
		if err := fs.Parse(args); err != nil {
			// Parse has printed the usage for --help already.
			if errors.Is(err, flag.ErrHelp) {
				return nil, errHelp
			}
			return nil, usageError{err.Error()}
		}
		if fs.NArg() == 0 {
			break
		}
		positional = append(positional, fs.Arg(0))
		args = fs.Args()[1:]
	}
	positional = append(positional, rest...)
	if len(positional) < least || len(positional) > most {
		return nil, usagef("artifacts %s takes %s; run artifacts %s --help", fs.Name(), what, fs.Name())
	}
	return positional, nil
}

// errHelp ends a run whose usage was asked for.
var errHelp = errors.New("help")

// print writes a result: as JSON with --json, otherwise as human writes it.
func (a *app) print(result any, human func(w io.Writer)) error {
	if a.json {
		encoder := json.NewEncoder(a.env.Stdout)
		encoder.SetIndent("", "  ")
		encoder.SetEscapeHTML(false)
		return encoder.Encode(result)
	}
	human(a.env.Stdout)
	return nil
}

// note tells the person something beside the result, on stderr so stdout stays the result alone.
func (a *app) note(format string, args ...any) {
	fmt.Fprintf(a.env.Stderr, format+"\n", args...)
}

// kindOf is how an error reads to a script: its exit status and a name for it.
func kindOf(err error) (int, string) {
	var usage usageError
	var done reported
	switch {
	case errors.As(err, &usage):
		return exitUsage, "usage"
	case errors.As(err, &done):
		return done.code, done.kind
	case errors.Is(err, artifacts.ErrUnauthorized):
		return exitUnauthorized, "unauthorized"
	case errors.Is(err, artifacts.ErrForbidden):
		return exitForbidden, "forbidden"
	case errors.Is(err, artifacts.ErrNotFound):
		return exitNotFound, "not_found"
	case errors.Is(err, artifacts.ErrGone):
		return exitNotFound, "gone"
	case errors.Is(err, artifacts.ErrVersionConflict):
		return exitConflict, "version_conflict"
	case errors.Is(err, artifacts.ErrConflict):
		return exitConflict, "conflict"
	case errors.Is(err, artifacts.ErrBadRequest):
		return exitFailure, "bad_request"
	case errors.Is(err, artifacts.ErrTooLarge):
		return exitFailure, "too_large"
	case errors.Is(err, artifacts.ErrRateLimited):
		return exitFailure, "rate_limited"
	case errors.Is(err, artifacts.ErrTakenDown):
		return exitFailure, "taken_down"
	case errors.Is(err, artifacts.ErrConnection):
		return exitFailure, "connection"
	case errors.Is(err, artifacts.ErrServer):
		return exitFailure, "server"
	}
	return exitFailure, "failed"
}

// fail reports a command's error, on stdout as JSON with --json, and returns the exit status.
func (a *app) fail(err error) int {
	if err == nil || errors.Is(err, errHelp) {
		return exitOK
	}
	code, kind := kindOf(err)
	message := err.Error()
	detail := map[string]any{"kind": kind}
	var refused *artifacts.Error
	if errors.As(err, &refused) {
		message = refused.Message
		if err != error(refused) {
			// What the command wraps the refusal in comes first, with the refusal's own message inside.
			message = strings.Replace(err.Error(), refused.Error(), refused.Message, 1)
		}
		if refused.Status != 0 {
			detail["status"] = refused.Status
		}
		if refused.Code != "" {
			detail["code"] = refused.Code
		}
		if refused.CurrentVersion != 0 {
			detail["current_version"] = refused.CurrentVersion
		}
	}
	detail["message"] = message
	var done reported
	switch {
	case a.json && errors.As(err, &done):
	case a.json:
		_ = a.print(map[string]any{"error": detail}, nil)
	default:
		fmt.Fprintf(a.env.Stderr, "artifacts: %s\n", strings.TrimSuffix(message, "\n"))
	}
	return code
}

func (a *app) version(args []string) error {
	fs := a.flags("version", "", "Print the version")
	if _, err := parse(fs, args, 0, 0, "no arguments"); err != nil {
		return err
	}
	return a.print(map[string]string{"version": a.env.Version, "sdk": artifacts.Version}, func(w io.Writer) {
		fmt.Fprintf(w, "artifacts %s\n", a.env.Version)
	})
}
