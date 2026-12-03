//go:build windows

package main

import (
	"os"
	"syscall"
)

var setConsoleMode = syscall.NewLazyDLL("kernel32.dll").NewProc("SetConsoleMode")

// enableEchoInput is ENABLE_ECHO_INPUT, the console mode flag that shows what is typed.
const enableEchoInput = 0x0004

// hideInput turns the console's echo off, and returns what turns it back on.
func hideInput() func() {
	console := syscall.Handle(os.Stdin.Fd())
	var mode uint32
	if syscall.GetConsoleMode(console, &mode) != nil {
		return func() {}
	}
	if result, _, _ := setConsoleMode.Call(uintptr(console), uintptr(mode&^enableEchoInput)); result == 0 {
		return func() {}
	}
	return func() { _, _, _ = setConsoleMode.Call(uintptr(console), uintptr(mode)) }
}
