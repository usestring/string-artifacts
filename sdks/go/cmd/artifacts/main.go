// Command artifacts is String Artifacts from a terminal: publish, list, pull, share and sync pages, for people,
// agents and CI.
//
//	go install github.com/usestring/string-artifacts/sdks/go/cmd/artifacts@latest
package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"runtime/debug"
	"strings"

	"github.com/usestring/string-artifacts/sdks/go/internal/cli"
)

// version is set at release with -ldflags "-X main.version=1.2.3"; go install takes it from the module's version.
var version = ""

func versionOf() string {
	if version != "" {
		return version
	}
	if info, ok := debug.ReadBuildInfo(); ok && info.Main.Version != "" && info.Main.Version != "(devel)" {
		return strings.TrimPrefix(info.Main.Version, "v")
	}
	return "dev"
}

func isTerminal(file *os.File) bool {
	info, err := file.Stat()
	return err == nil && info.Mode()&os.ModeCharDevice != 0
}

// readSecret reads a line typed with echo off, and puts echo back if the read is interrupted.
func readSecret(prompt string) (string, error) {
	fmt.Fprint(os.Stderr, prompt)
	restore := hideInput()
	interrupted := make(chan os.Signal, 1)
	signal.Notify(interrupted, os.Interrupt)
	defer signal.Stop(interrupted)
	type read struct {
		line string
		err  error
	}
	lines := make(chan read, 1)
	go func() {
		line, err := bufio.NewReader(os.Stdin).ReadString('\n')
		lines <- read{line, err}
	}()
	select {
	case got := <-lines:
		restore()
		fmt.Fprintln(os.Stderr)
		if got.err != nil && !errors.Is(got.err, io.EOF) {
			return "", got.err
		}
		return strings.TrimSpace(got.line), nil
	case <-interrupted:
		restore()
		fmt.Fprintln(os.Stderr)
		os.Exit(130)
		return "", nil
	}
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	code := cli.Main(ctx, cli.Env{
		Args:        os.Args[1:],
		Stdin:       os.Stdin,
		Stdout:      os.Stdout,
		Stderr:      os.Stderr,
		Getenv:      os.Getenv,
		Interactive: isTerminal(os.Stdin),
		ReadSecret:  readSecret,
		Version:     versionOf(),
	})
	stop()
	os.Exit(code)
}
