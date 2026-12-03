package artifacts

import (
	"errors"
	"fmt"
	"time"
)

// The kinds of error a call returns. Match them with errors.Is; errors.As with *Error gives the details.
var (
	// ErrBadRequest is a request the server or this client found malformed: a bad path, a missing index.html.
	ErrBadRequest = errors.New("bad request")
	// ErrUnauthorized is a key or token that is missing, unknown, revoked or expired.
	ErrUnauthorized = errors.New("unauthorized")
	// ErrForbidden is a call the caller may not make: too low a role, or a key that may not call the tool.
	ErrForbidden = errors.New("forbidden")
	// ErrNotFound is something missing, or not visible to the caller: the server answers both the same way.
	ErrNotFound = errors.New("not found")
	// ErrConflict is a change that clashes with the current state, such as a share link that is already live.
	ErrConflict = errors.New("conflict")
	// ErrVersionConflict is a publish that would have overwritten a version its caller never read. It is an
	// ErrConflict too. Read the artifact again, then publish with its version as ExpectedVersion.
	ErrVersionConflict = errors.New("version conflict")
	// ErrGone is a deleted artifact, or a share link that was revoked or expired.
	ErrGone = errors.New("gone")
	// ErrTooLarge is a version over the files or bytes limit, or a call over a quota.
	ErrTooLarge = errors.New("too large")
	// ErrRateLimited is a key over its per-minute limit, after the client's retries.
	ErrRateLimited = errors.New("rate limited")
	// ErrTakenDown is an artifact an administrator took down.
	ErrTakenDown = errors.New("taken down")
	// ErrServer is a failure on the server, or a feature waiting on a migration its operator has not applied.
	ErrServer = errors.New("server error")
	// ErrConnection is a call that got no answer: the connection failed or timed out.
	ErrConnection = errors.New("no answer")
)

// Error is what String Artifacts or this client refused.
type Error struct {
	// Status is the HTTP status the server answered, or 0 when it never answered.
	Status int
	// Code is the server's machine-readable reason, such as version_conflict.
	Code    string
	Message string
	// CurrentVersion is, with a version conflict, the version the artifact is at, or 0 when unknown.
	CurrentVersion int
	// RetryAfter is, with ErrRateLimited, how long the server asked callers to wait.
	RetryAfter time.Duration
	// Err is what failed underneath, for a connection that got no answer.
	Err             error
	kind            error
	retryAfterKnown bool
}

func (e *Error) Error() string {
	if e.Status == 0 {
		return "string artifacts: " + e.Message
	}
	return fmt.Sprintf("string artifacts: %s (%d)", e.Message, e.Status)
}

// Unwrap makes errors.Is match the error's kind, and what failed underneath.
func (e *Error) Unwrap() []error {
	kinds := []error{e.kind}
	if e.kind == ErrVersionConflict {
		kinds = append(kinds, ErrConflict)
	}
	if e.Err != nil {
		kinds = append(kinds, e.Err)
	}
	return kinds
}

// ClientSide reports whether this client refused the call before sending anything.
func (e *Error) ClientSide() bool {
	return e.Status == 0 && e.kind != ErrConnection
}

func refused(kind error, format string, args ...any) *Error {
	return &Error{kind: kind, Message: fmt.Sprintf(format, args...)}
}

// errorBody is the server's error object, which REST sends as its body and MCP in the tool result.
type errorBody struct {
	Status         int    `json:"status"`
	Message        string `json:"message"`
	Code           string `json:"code"`
	CurrentVersion int    `json:"current_version"`
	// RetryAfter is the seconds a 429 asks callers to wait, which MCP has no header to say.
	RetryAfter *int `json:"retry_after"`
}

func errorFor(status int, body errorBody) *Error {
	message := body.Message
	if message == "" {
		message = fmt.Sprintf("String Artifacts answered %d", status)
	}
	e := &Error{Status: status, Code: body.Code, Message: message}
	switch {
	case status == 400:
		e.kind = ErrBadRequest
	case status == 401:
		e.kind = ErrUnauthorized
	case status == 403:
		e.kind = ErrForbidden
	case status == 404:
		e.kind = ErrNotFound
	case status == 409 && body.Code == "version_conflict":
		e.kind, e.CurrentVersion = ErrVersionConflict, body.CurrentVersion
	case status == 409:
		e.kind = ErrConflict
	case status == 410:
		e.kind = ErrGone
	case status == 413:
		e.kind = ErrTooLarge
	case status == 429:
		e.kind = ErrRateLimited
		if body.RetryAfter != nil {
			e.RetryAfter, e.retryAfterKnown = time.Duration(*body.RetryAfter)*time.Second, true
		}
	case status == 451:
		e.kind = ErrTakenDown
	default:
		e.kind = ErrServer
	}
	return e
}
