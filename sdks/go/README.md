# String Artifacts for Go

A typed client for [String Artifacts](../README.md): publish, read, version and share the pages people
and agents make. It uses only the standard library and needs Go 1.23 or later.

```bash
go get github.com/usestring/string-artifacts/sdks/go
```

## Quickstart

```go
import artifacts "github.com/usestring/string-artifacts/sdks/go"

client, err := artifacts.New(artifacts.Options{BaseURL: "https://artifacts.example.com", APIKey: os.Getenv("ARTIFACTS_KEY")})
if err != nil {
	return err
}
page, err := client.PublishArtifact(ctx, artifacts.PublishRequest{Title: "Q3 plan", HTML: "<h1>Q3</h1>", Visibility: artifacts.VisibilityOrg})
if err != nil {
	return err
}

_, err = client.PublishVersion(ctx, page.ID, artifacts.PublishVersionRequest{HTML: "<h1>Q3, revised</h1>", ExpectedVersion: page.Version})
var refused *artifacts.Error
if errors.Is(err, artifacts.ErrVersionConflict) && errors.As(err, &refused) {
	log.Printf("someone published v%d first; read it again", refused.CurrentVersion)
}

read, err := client.ReadArtifact(ctx, page.ID, artifacts.ReadArtifactParams{})
```

`BaseURL` is the instance's app origin. Set `APIKey` (`sk_art_…`, from
the instance's `/agents` page) to call the REST API. Set `AccessToken` (`oat_…`, from an OAuth
connection) to call `/mcp`.

An access token lasts an hour. With `OAuth`, the client renews it from the connection's refresh token
when it runs out or is refused. The refresh token is replaced each time, and using an old one again
ends the connection, so store each new one and keep a single client per connection:

```go
client, err := artifacts.New(artifacts.Options{
	BaseURL:     baseURL,
	AccessToken: saved.AccessToken,
	OAuth:       &artifacts.OAuth{ClientID: saved.ClientID, RefreshToken: saved.RefreshToken, OnTokens: save},
})
```

## Publishing files and directories

```go
files, err := artifacts.FilesFromPath("./report", artifacts.Limits{}) // needs ./report/index.html
page, err := client.PublishArtifact(ctx, artifacts.PublishRequest{Title: "Weekly report", Files: files})
```

Text files go as UTF-8 and everything else as base64, and dot files are left out. Every publish is
checked before it is sent: relative paths, an `index.html`, and at most 500 files and 25 MB unless
`Options.Limits` says otherwise. A failed check is an `*Error` whose `ClientSide()` is true.

## More calls

```go
for artifact, err := range client.Artifacts(ctx, artifacts.ListArtifactsParams{Scope: artifacts.ListScopeMine}) {
	if err != nil {
		return err
	}
	fmt.Println(artifact.Title)
}

client.UpdateArtifactSettings(ctx, page.ID, artifacts.SettingsRequest{Visibility: artifacts.VisibilityPublic})
links, err := client.ListShareLinks(ctx, page.ID)
password := "partner-pass"
client.UpdateShareLink(ctx, page.ID, links.Links[0].ID, artifacts.UpdateShareLinkRequest{Password: &password})
client.ShareResource(ctx, artifacts.Resource{Type: artifacts.ResourceTypeArtifact, ID: page.ID},
	artifacts.ShareRequest{Principal: artifacts.PrincipalRef{Email: "ana@example.com"}, Role: artifacts.RoleViewer})
client.DeleteArtifact(ctx, page.ID) // to the trash; RestoreArtifact brings it back, PurgeArtifact ends it

// The data a page reads, such as a dashboard's data/latest.json, without a new version.
client.WriteDataFile(ctx, page.ID, "data/latest.json", data, artifacts.DataFileParams{})
files, err := client.ListDataFiles(ctx, page.ID)
client.DeleteDataFile(ctx, page.ID, "data/latest.json", artifacts.DataFileParams{}) // the page reads its version's file there again
```

A service whose key may act for people calls `client.ActingAs(email)` for each person it
serves. Set it from your own code, never from a model's output.

The [artifacts command](cmd/artifacts/README.md) is written on this SDK, and these calls are what it adds:

```go
link, err := client.DownloadArtifact(ctx, page.ID, 0) // the current version's files, and a link to each for an hour
for _, file := range link.Files {
	data, err := client.DownloadFile(ctx, link, file) // checked against its size and sha256
}
saved, err := client.DownloadArtifactWithState(ctx, page.ID, 0) // for its editors, with its shared saved data in State
added, err := client.ImportState(ctx, copied.ID, artifacts.ImportStateRequest{Documents: saved.State.Documents})
diff, err := client.DiffVersions(ctx, page.ID, artifacts.DiffParams{From: 1, To: 2})
project, err := client.CreateProject(ctx, artifacts.CreateProjectRequest{Name: "Reports"})
made, err := client.CreateKey(ctx, artifacts.CreateKeyRequest{Name: "CI", Scope: artifacts.KeyScopeWrite, Projects: []string{project.ID}})
entry, err := client.CreateEntry(ctx, artifacts.CreateEntryRequest{Title: "Decisions", Format: artifacts.EntryFormatMarkdown, Content: "# Decisions\n"})
written, err := client.WriteEntry(ctx, entry.ID, artifacts.WriteEntryRequest{Content: "# Decisions\n\n- Ship it\n", ExpectedVersion: entry.Version})
```

A download link reads as the client's key, so give it to no one else; `DownloadFile` sends no key. A key made with
`CreateKey` never does more than the key that makes it. `WriteEntry` names the version it read, so a write landed since
is an `ErrVersionConflict` and nothing is written.

## Signing in in the browser

`StartLogin` makes an OAuth connection the way a native app does: it registers with the instance, listens on a
loopback port, and returns the consent page's address to open. `Wait` returns the tokens once the browser comes back,
and `Finish` takes the address a person pastes when their browser runs on another machine. `RefreshLogin` renews
the access token in one request, for a program that keeps the tokens itself, and `RevokeLogin` ends a connection.

```go
login, err := artifacts.StartLogin(ctx, artifacts.LoginOptions{BaseURL: baseURL, ClientName: "my tool"})
defer login.Close()
fmt.Println("Open", login.URL)
tokens, err := login.Wait(ctx)
client, err := artifacts.New(artifacts.Options{BaseURL: baseURL, AccessToken: tokens.AccessToken,
	OAuth: &artifacts.OAuth{ClientID: tokens.ClientID, RefreshToken: tokens.RefreshToken, OnTokens: save}})
```

## Errors and retries

Every refusal is an `*Error` whose kind `errors.Is` matches: `ErrNotFound`, `ErrForbidden`,
`ErrConflict` (which `ErrVersionConflict` also matches), `ErrTooLarge`, `ErrRateLimited`, `ErrGone` and
the rest. Its `Status`, `Message` and, for a version conflict, `CurrentVersion` give the details.
Retries follow [the SDKs' policy](../README.md#errors-and-retries): `Options.Retry` tunes it, and
`Options.Timeout` bounds each attempt.
The default HTTP client never follows a redirect, so a key goes nowhere else.
