package cli

import (
	"fmt"
	"io"
	"strings"
	"time"
	"unicode/utf8"

	artifacts "github.com/usestring/string-artifacts/sdks/go"
)

func (a *app) share(args []string) error {
	fs := a.flags("share", "<id> [--expires WHEN] [--password] [--one-time | --max-opens N] [--label NAME]", "Make a link anyone can open an artifact through, making it public first")
	expires := fs.String("expires", "", "when the link stops working: a span such as 7d or 12h, a date such as 2026-12-31, or an RFC 3339 time")
	password := fs.Bool("password", false, "read a password of 6 to 200 characters from stdin, which visitors type before the page opens")
	oneTime := fs.Bool("one-time", false, "the link opens in one browser only")
	maxOpens := fs.Int("max-opens", 0, "how many browsers may open the link; one that has opened it reopens it for a day")
	label := fs.String("label", "", "whom the link is for: one more link, beside the artifact's public link")
	rest, err := parse(fs, args, 1, 1, "one artifact id or address")
	if err != nil {
		return err
	}
	id, _, err := artifactRef(rest[0])
	if err != nil {
		return err
	}
	if *oneTime && *maxOpens != 0 {
		return usagef("--one-time is --max-opens 1; pass one of them")
	}
	if *maxOpens < 0 {
		return usagef("--max-opens is how many browsers may open the link, from 1")
	}
	maxUses := *maxOpens
	if *oneTime {
		maxUses = 1
	}
	expiresAt, err := when(*expires, time.Now())
	if err != nil {
		return err
	}
	secret := ""
	if *password {
		if secret, err = a.readLine("Password for the link: ", true); err != nil {
			return err
		}
		if n := utf8.RuneCountInString(secret); n < 6 || n > 200 {
			return usagef("a link's password is 6 to 200 characters")
		}
	}
	client, err := a.client()
	if err != nil {
		return err
	}
	links, err := client.ListShareLinks(a.ctx, id)
	if err != nil {
		return err
	}
	previous, madePublic := links.Visibility, false
	if previous != artifacts.VisibilityPublic {
		// Making it public gives it a public link, which the listing then shows.
		if _, err := client.UpdateArtifactSettings(a.ctx, id, artifacts.SettingsRequest{Visibility: artifacts.VisibilityPublic}); err != nil {
			return err
		}
		if links, err = client.ListShareLinks(a.ctx, id); err != nil {
			return err
		}
		if links.Visibility != artifacts.VisibilityPublic {
			return fmt.Errorf("making %s public waits for a person's review; share it once that is approved", id)
		}
		madePublic = true
		a.note("Made %s public: anyone with its link can open it, and the team sees it listed.", id)
	}
	changed, err := a.shareLink(client, id, links, *label, expiresAt, secret, maxUses)
	if err != nil && madePublic {
		// It was made public for a link that was not made as asked, so it goes back as it was.
		if _, undo := client.UpdateArtifactSettings(a.ctx, id, artifacts.SettingsRequest{Visibility: previous}); undo != nil {
			return fmt.Errorf("%w; %s is public still, as setting it back to %s failed: %v", err, id, previous, undo)
		}
		a.note("Set %s back to %s.", id, previous)
	}
	if err != nil {
		return err
	}
	link := &changed.ShareLink
	protected := expiresAt != "" || secret != "" || maxUses > 0
	if protected && changed.PublicMode == artifacts.PublicModeID {
		a.note("Its address still opens it for anyone, past the link's limits, until a link of it is revoked: artifacts revoke %s --reissue makes its links the only way in.", id)
	}
	result := map[string]any{"artifact_id": id, "made_public": madePublic, "public_mode": changed.PublicMode, "link": link}
	return a.print(result, func(w io.Writer) {
		fmt.Fprintln(w, deref(link.URL))
		details := []string{}
		if link.Label != nil {
			details = append(details, "is for "+*link.Label)
		}
		if link.ExpiresAt != nil {
			details = append(details, "expires "+stamp(*link.ExpiresAt)+" UTC")
		}
		if link.Password {
			details = append(details, "asks for a password")
		}
		switch {
		case link.MaxUses != nil && *link.MaxUses == 1:
			details = append(details, "opens in one browser")
		case link.MaxUses != nil:
			details = append(details, fmt.Sprintf("opens in %d browsers", *link.MaxUses))
		}
		if len(details) > 0 {
			a.note("The link %s.", strings.Join(details, ", "))
		}
	})
}

// shareLink makes the link share asks for: a recipient's when label names one, else the public link, made or given the
// limits asked for, or as it is when none are.
func (a *app) shareLink(client *artifacts.Client, id string, links *artifacts.ShareLinks, label, expiresAt, secret string, maxUses int) (*artifacts.ChangedShareLink, error) {
	var public *artifacts.ShareLink
	for i := range links.Links {
		if links.Links[i].Label == nil && links.Links[i].State == artifacts.LinkStateLive {
			public = &links.Links[i]
			break
		}
	}
	protected := expiresAt != "" || secret != "" || maxUses > 0
	made := label != "" || public == nil
	var changed *artifacts.ChangedShareLink
	var err error
	switch {
	case made:
		changed, err = client.CreateShareLink(a.ctx, id, artifacts.CreateShareLinkRequest{Label: label, ExpiresAt: expiresAt, MaxUses: maxUses, Password: secret})
	case protected:
		request := artifacts.UpdateShareLinkRequest{}
		if expiresAt != "" {
			request.ExpiresAt = &expiresAt
		}
		if secret != "" {
			request.Password = &secret
		}
		if maxUses > 0 {
			request.MaxUses = &maxUses
		}
		changed, err = client.UpdateShareLink(a.ctx, id, public.ID, request)
	default:
		changed = &artifacts.ChangedShareLink{ShareLink: *public, PublicMode: links.PublicMode}
	}
	if err != nil {
		return nil, err
	}
	if maxUses > 0 && (changed.MaxUses == nil || *changed.MaxUses != maxUses) {
		// A server from before use limits keeps none, so a link that opens any number of times is taken back.
		if made {
			if _, err := client.RevokeShareLink(a.ctx, id, changed.ID, artifacts.RevokeShareLinkRequest{}); err != nil {
				return nil, fmt.Errorf("this server made link %s with no use limit, and revoking it failed: %w", changed.ID, err)
			}
		}
		return nil, fmt.Errorf("this server cannot limit how many browsers open a link; share without --one-time and --max-opens")
	}
	return changed, nil
}

func (a *app) revoke(args []string) error {
	fs := a.flags("revoke", "<id> [LINK-ID] [--reissue]", "Turn an artifact's share link off for good")
	reissue := fs.Bool("reissue", false, "make a new link in its place, with the same label, expiry, password and use limit")
	rest, err := parse(fs, args, 1, 2, "an artifact id, and the link's id when it has more than one live link")
	if err != nil {
		return err
	}
	id, _, err := artifactRef(rest[0])
	if err != nil {
		return err
	}
	client, err := a.client()
	if err != nil {
		return err
	}
	linkID := ""
	if len(rest) == 2 {
		linkID = rest[1]
	} else {
		links, err := client.ListShareLinks(a.ctx, id)
		if err != nil {
			return err
		}
		live := []string{}
		for _, link := range links.Links {
			if link.State == artifacts.LinkStateLive {
				live = append(live, link.ID)
			}
		}
		switch len(live) {
		case 0:
			return fmt.Errorf("%s has no live link to revoke", id)
		case 1:
			linkID = live[0]
		default:
			return usagef("%s has %d live links (%s); name the one to revoke", id, len(live), strings.Join(live, ", "))
		}
	}
	revoked, err := client.RevokeShareLink(a.ctx, id, linkID, artifacts.RevokeShareLinkRequest{Reissue: reissue})
	if err != nil {
		return err
	}
	return a.print(revoked, func(w io.Writer) {
		fmt.Fprintf(w, "Revoked link %s of %s.\n", revoked.Revoked.ID, id)
		if revoked.Reissued != nil {
			fmt.Fprintf(w, "New link: %s\n", deref(revoked.Reissued.URL))
		}
	})
}
