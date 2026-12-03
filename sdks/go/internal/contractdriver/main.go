// Command contractdriver is the contract suite's driver for this SDK: one JSON request per line on stdin, one JSON
// reply per line on stdout. sdks/contract/README.md describes the protocol every SDK's driver speaks.
package main

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"time"

	artifacts "github.com/usestring/string-artifacts/sdks/go"
)

type config struct {
	BaseURL     string           `json:"base_url"`
	APIKey      string           `json:"api_key"`
	AccessToken string           `json:"access_token"`
	Transport   string           `json:"transport"`
	ActAs       *artifacts.ActAs `json:"act_as"`
	OAuth       *struct {
		ClientID     string `json:"client_id"`
		RefreshToken string `json:"refresh_token"`
	} `json:"oauth"`
	MaxRetries *int `json:"max_retries"`
	Limits     struct {
		Files int   `json:"files"`
		Bytes int64 `json:"bytes"`
	} `json:"limits"`
}

type listParams struct {
	Scope           artifacts.ListScope `json:"scope"`
	Owner           string              `json:"owner"`
	Query           string              `json:"query"`
	ProjectID       string              `json:"project_id"`
	IncludeChildren *bool               `json:"include_children"`
	Favorite        bool                `json:"favorite"`
	Sort            artifacts.ListSort  `json:"sort"`
	Limit           int                 `json:"limit"`
	Cursor          string              `json:"cursor"`
}

func (p listParams) sdk() artifacts.ListArtifactsParams {
	return artifacts.ListArtifactsParams(p)
}

type resource struct {
	Type artifacts.ResourceType `json:"type"`
	ID   string                 `json:"id"`
}

type args struct {
	Params     json.RawMessage        `json:"params"`
	Request    json.RawMessage        `json:"request"`
	ArtifactID string                 `json:"artifact_id"`
	LinkID     string                 `json:"link_id"`
	Path       string                 `json:"path"`
	Resource   resource               `json:"resource"`
	Principal  artifacts.PrincipalRef `json:"principal"`
}

func decode[T any](raw json.RawMessage) (T, error) {
	var out T
	if len(raw) == 0 || string(raw) == "null" {
		return out, nil
	}
	return out, json.Unmarshal(raw, &out)
}

func run(ctx context.Context, c *artifacts.Client, limits artifacts.Limits, op string, a args) (any, error) {
	r := artifacts.Resource{Type: a.Resource.Type, ID: a.Resource.ID}
	switch op {
	case "whoami":
		return c.Whoami(ctx)
	case "list":
		p, err := decode[listParams](a.Params)
		if err != nil {
			return nil, err
		}
		return c.ListArtifacts(ctx, p.sdk())
	case "list_all":
		p, err := decode[listParams](a.Params)
		if err != nil {
			return nil, err
		}
		ids := []string{}
		for artifact, err := range c.Artifacts(ctx, p.sdk()) {
			if err != nil {
				return nil, err
			}
			ids = append(ids, artifact.ID)
		}
		return map[string]any{"ids": ids}, nil
	case "publish":
		request, err := decode[artifacts.PublishRequest](a.Request)
		if err != nil {
			return nil, err
		}
		return c.PublishArtifact(ctx, request)
	case "publish_version":
		request, err := decode[artifacts.PublishVersionRequest](a.Request)
		if err != nil {
			return nil, err
		}
		return c.PublishVersion(ctx, a.ArtifactID, request)
	case "publish_path":
		request, err := decode[artifacts.PublishRequest](a.Request)
		if err != nil {
			return nil, err
		}
		if request.Files, err = artifacts.FilesFromPath(a.Path, limits); err != nil {
			return nil, err
		}
		return c.PublishArtifact(ctx, request)
	case "read":
		p, err := decode[artifacts.ReadArtifactParams](a.Params)
		if err != nil {
			return nil, err
		}
		read, err := c.ReadArtifact(ctx, a.ArtifactID, p)
		if err != nil {
			return nil, err
		}
		data, err := read.File.Data()
		if err != nil {
			return nil, err
		}
		var encoded *string
		if read.File.Inline() {
			text := base64.StdEncoding.EncodeToString(data)
			encoded = &text
		}
		return struct {
			*artifacts.ReadResult
			DataBase64 *string `json:"data_base64"`
		}{read, encoded}, nil
	case "update_settings":
		request, err := decode[artifacts.SettingsRequest](a.Request)
		if err != nil {
			return nil, err
		}
		return c.UpdateArtifactSettings(ctx, a.ArtifactID, request)
	case "list_versions":
		return c.ListVersions(ctx, a.ArtifactID)
	case "delete":
		return c.DeleteArtifact(ctx, a.ArtifactID)
	case "purge":
		return c.PurgeArtifact(ctx, a.ArtifactID)
	case "restore":
		return c.RestoreArtifact(ctx, a.ArtifactID)
	case "list_links":
		return c.ListShareLinks(ctx, a.ArtifactID)
	case "create_link":
		request, err := decode[artifacts.CreateShareLinkRequest](a.Request)
		if err != nil {
			return nil, err
		}
		return c.CreateShareLink(ctx, a.ArtifactID, request)
	case "update_link":
		request, err := decode[artifacts.UpdateShareLinkRequest](a.Request)
		if err != nil {
			return nil, err
		}
		return c.UpdateShareLink(ctx, a.ArtifactID, a.LinkID, request)
	case "revoke_link":
		request, err := decode[artifacts.RevokeShareLinkRequest](a.Request)
		if err != nil {
			return nil, err
		}
		return c.RevokeShareLink(ctx, a.ArtifactID, a.LinkID, request)
	case "share":
		request, err := decode[artifacts.ShareRequest](a.Request)
		if err != nil {
			return nil, err
		}
		return c.ShareResource(ctx, r, request)
	case "unshare":
		return c.UnshareResource(ctx, r, a.Principal)
	case "list_grants":
		return c.ListGrants(ctx, r)
	}
	return nil, fmt.Errorf("unknown op %s", op)
}

var kinds = []struct {
	err  error
	name string
}{
	{artifacts.ErrVersionConflict, "version_conflict"}, {artifacts.ErrConflict, "conflict"}, {artifacts.ErrBadRequest, "bad_request"},
	{artifacts.ErrUnauthorized, "unauthorized"}, {artifacts.ErrForbidden, "forbidden"}, {artifacts.ErrNotFound, "not_found"},
	{artifacts.ErrGone, "gone"}, {artifacts.ErrTooLarge, "too_large"}, {artifacts.ErrRateLimited, "rate_limited"},
	{artifacts.ErrTakenDown, "taken_down"}, {artifacts.ErrServer, "server"}, {artifacts.ErrConnection, "connection"},
}

func describe(err error) map[string]any {
	out := map[string]any{"kind": "unexpected", "status": 0, "message": err.Error(), "current_version": nil, "client_side": false}
	var e *artifacts.Error
	if !errors.As(err, &e) {
		return out
	}
	for _, kind := range kinds {
		if errors.Is(err, kind.err) {
			out["kind"] = kind.name
			break
		}
	}
	out["status"], out["message"], out["client_side"] = e.Status, e.Message, e.ClientSide()
	if e.CurrentVersion > 0 {
		out["current_version"] = e.CurrentVersion
	}
	return out
}

func newClient(cfg config) (*artifacts.Client, artifacts.Limits, error) {
	retry := artifacts.RetryPolicy{MaxRetries: 2, BaseDelay: time.Millisecond, MaxDelay: time.Second}
	if cfg.MaxRetries != nil {
		retry.MaxRetries = *cfg.MaxRetries
	}
	limits := artifacts.Limits{Files: cfg.Limits.Files, Bytes: cfg.Limits.Bytes}
	var oauth *artifacts.OAuth
	if cfg.OAuth != nil {
		oauth = &artifacts.OAuth{ClientID: cfg.OAuth.ClientID, RefreshToken: cfg.OAuth.RefreshToken}
	}
	c, err := artifacts.New(artifacts.Options{
		BaseURL:     cfg.BaseURL,
		APIKey:      cfg.APIKey,
		AccessToken: cfg.AccessToken,
		OAuth:       oauth,
		Transport:   artifacts.Transport(cfg.Transport),
		ActAs:       cfg.ActAs,
		Retry:       &retry,
		Limits:      limits,
	})
	return c, limits, err
}

func main() {
	in := bufio.NewScanner(os.Stdin)
	in.Buffer(make([]byte, 1<<20), 256<<20)
	out := json.NewEncoder(os.Stdout)
	for in.Scan() {
		var request struct {
			ID     int    `json:"id"`
			Client config `json:"client"`
			Op     string `json:"op"`
			Args   args   `json:"args"`
		}
		if err := json.Unmarshal(in.Bytes(), &request); err != nil {
			fmt.Fprintln(os.Stderr, "contractdriver:", err)
			os.Exit(1)
		}
		reply := map[string]any{"id": request.ID}
		c, limits, err := newClient(request.Client)
		var result any
		if err == nil {
			result, err = run(context.Background(), c, limits, request.Op, request.Args)
		}
		if err != nil {
			reply["ok"], reply["error"] = false, describe(err)
		} else {
			reply["ok"], reply["result"] = true, result
		}
		if err := out.Encode(reply); err != nil {
			fmt.Fprintln(os.Stderr, "contractdriver:", err)
			os.Exit(1)
		}
	}
}
