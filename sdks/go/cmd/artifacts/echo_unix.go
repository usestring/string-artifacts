//go:build !windows

package main

import (
	"os"
	"os/exec"
)

// hideInput turns the terminal's echo off with stty, and returns what turns it back on.
func hideInput() func() {
	stty := func(arg string) error {
		command := exec.Command("stty", arg)
		command.Stdin = os.Stdin
		return command.Run()
	}
	if stty("-echo") != nil {
		return func() {}
	}
	return func() { _ = stty("echo") }
}
