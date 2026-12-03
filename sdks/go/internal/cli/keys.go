package cli

import (
	"fmt"
	"io"
	"maps"
	"slices"
	"strings"
	"time"

	artifacts "github.com/usestring/string-artifacts/sdks/go"
)

// subcommand runs the subcommand args names, or prints the command's usage.
func (a *app) subcommand(name string, args []string, subcommands map[string]func([]string) error, fallback string) error {
	// Flags alone, such as projects --all, are the fallback's.
	if fallback != "" && (len(args) == 0 || strings.HasPrefix(args[0], "-") && args[0] != "--help" && args[0] != "-h") {
		return subcommands[fallback](args)
	}
	if len(args) > 0 {
		if run, ok := subcommands[args[0]]; ok {
			return run(args[1:])
		}
	}
	names := slices.Sorted(maps.Keys(subcommands))
	if len(args) > 0 && (args[0] == "--help" || args[0] == "-h") {
		fmt.Fprintf(a.env.Stdout, "%s\n\nUsage: artifacts %s %s\n", find(name).summary, name, strings.Join(names, "|"))
		return errHelp
	}
	return usagef("artifacts %s takes %s", name, strings.Join(names, ", "))
}

func (a *app) keys(args []string) error {
	return a.subcommand("keys", args, map[string]func([]string) error{
		"list":   a.keysList,
		"create": a.keysCreate,
		"revoke": a.keysRevoke,
	}, "")
}

func (a *app) keysList(args []string) error {
	fs := a.flags("keys list", "[--agent ID] [--all]", "List the API keys and browser connections that act as you, or as an agent you made")
	agent := fs.String("agent", "", "an agent you made (agt_…), to list its keys instead")
	all := fs.Bool("all", false, "include revoked and expired keys")
	if _, err := parse(fs, args, 0, 0, "no arguments"); err != nil {
		return err
	}
	client, err := a.client()
	if err != nil {
		return err
	}
	keys, err := client.ListKeys(a.ctx, artifacts.ListKeysParams{AgentID: *agent, IncludeRevoked: *all})
	if err != nil {
		return err
	}
	return a.print(keys, func(w io.Writer) {
		table := newTable(w, "", "ID", "NAME", "PREFIX", "SCOPE", "LAST USED", "EXPIRES", "REVOKED")
		for _, key := range keys.Keys {
			mark := ""
			if key.Current {
				mark = "*"
			}
			table.row(mark, key.ID, key.Name, key.Prefix, string(key.Scope), optionalStamp(key.LastUsedAt, "never"), optionalStamp(key.ExpiresAt, "never"), optionalStamp(key.RevokedAt, ""))
		}
		table.flush()
	})
}

func optionalStamp(value *string, none string) string {
	if value == nil {
		return none
	}
	return stamp(*value)
}

func (a *app) keysCreate(args []string) error {
	fs := a.flags("keys create", "<name> [flags]", "Make an API key, which acts as you or as an agent you made and never does more than the key you use")
	write := fs.Bool("write", false, "let it publish and change things; without it the key only reads")
	expires := fs.String("expires", "", "when it stops working: 90d, a date such as 2026-12-31, or an RFC 3339 time (default: when yours does, else never)")
	var tools, projects list
	fs.Var(&tools, "tools", "the only tools it may call besides whoami, comma-separated (default: the ones yours may call)")
	fs.Var(&projects, "project", "a project it is limited to, with everything inside it, by id or path; repeat for more")
	maxVisibility := fs.String("max-visibility", "", "the most visible page it may publish or change: private, org or public")
	agent := fs.String("agent", "", "make the key for this agent of yours (agt_…) instead of for you")
	rest, err := parse(fs, args, 1, 1, "the key's name, such as \"CI publishing\"")
	if err != nil {
		return err
	}
	expiresAt, err := when(*expires, time.Now())
	if err != nil {
		return err
	}
	cap, err := visibilityOf(*maxVisibility)
	if err != nil {
		return err
	}
	client, err := a.client()
	if err != nil {
		return err
	}
	request := artifacts.CreateKeyRequest{Name: rest[0], ExpiresAt: expiresAt, Tools: tools, MaxVisibility: cap, AgentID: *agent}
	if *write {
		request.Scope = artifacts.KeyScopeWrite
	}
	for _, ref := range projects {
		found, err := a.findProject(client, ref)
		if err != nil {
			return err
		}
		request.Projects = append(request.Projects, found.ID)
	}
	made, err := client.CreateKey(a.ctx, request)
	if err != nil {
		return err
	}
	return a.print(made, func(w io.Writer) {
		fmt.Fprintln(w, made.Secret)
		a.note("Made %s key %q (%s), acting as %s. This is the only time it is shown; store it now.", made.Key.Scope, made.Key.Name, made.Key.ID, made.Key.Holder.Name)
	})
}

func (a *app) keysRevoke(args []string) error {
	fs := a.flags("keys revoke", "<key-id>", "Revoke a key or browser connection of yours or of an agent you made, at once and for good")
	rest, err := parse(fs, args, 1, 1, "one key id (key_…), as keys list shows it")
	if err != nil {
		return err
	}
	client, err := a.client()
	if err != nil {
		return err
	}
	revoked, err := client.RevokeKey(a.ctx, rest[0])
	if err != nil {
		return err
	}
	return a.print(revoked, func(w io.Writer) {
		fmt.Fprintf(w, "Revoked %s (%q).\n", revoked.Key.ID, revoked.Key.Name)
		if revoked.Key.Current {
			a.note("That was the key this profile signs in with; sign in again with artifacts login.")
		}
	})
}

// findProject is a project named by its id (prj_…) or by its path from the top level, such as Reports/Weekly.
func (a *app) findProject(client *artifacts.Client, ref string) (*artifacts.Project, error) {
	if strings.HasPrefix(ref, "prj_") {
		return client.ReadProject(a.ctx, ref)
	}
	parent := ""
	var found *artifacts.Project
	for _, name := range strings.Split(strings.Trim(ref, "/"), "/") {
		found = nil
		for project, err := range client.Projects(a.ctx, artifacts.ListProjectsParams{ParentID: parent, Limit: 100}) {
			if err != nil {
				return nil, err
			}
			if project.Name == name || (found == nil && strings.EqualFold(project.Name, name)) {
				p := project
				found = &p
				if project.Name == name {
					break
				}
			}
		}
		if found == nil {
			return nil, notFoundError{fmt.Sprintf("no project %q that you can see; artifacts projects lists them", ref)}
		}
		parent = found.ID
	}
	return found, nil
}

// projectID is the id of the project ref names, by id or path; "" for "".
func (a *app) projectID(client *artifacts.Client, ref string) (string, error) {
	if ref == "" {
		return "", nil
	}
	found, err := a.findProject(client, ref)
	if err != nil {
		return "", err
	}
	return found.ID, nil
}

// notFoundError is something the command looked for and did not find, which a script tells apart like a 404.
type notFoundError struct{ message string }

func (e notFoundError) Error() string { return e.message }
func (e notFoundError) Unwrap() error { return artifacts.ErrNotFound }

func (a *app) projects(args []string) error {
	return a.subcommand("projects", args, map[string]func([]string) error{
		"list":   a.projectsList,
		"create": a.projectsCreate,
	}, "list")
}

func (a *app) projectsList(args []string) error {
	fs := a.flags("projects list", "[--parent P] [--all]", "List the projects you can see, a level at a time")
	parent := fs.String("parent", "", "list the projects inside this one, by id or path")
	all := fs.Bool("all", false, "every level below, as paths")
	if _, err := parse(fs, args, 0, 0, "no arguments"); err != nil {
		return err
	}
	client, err := a.client()
	if err != nil {
		return err
	}
	parentID, err := a.projectID(client, *parent)
	if err != nil {
		return err
	}
	found := []artifacts.Project{}
	var walk func(id string) error
	walk = func(id string) error {
		for project, err := range client.Projects(a.ctx, artifacts.ListProjectsParams{ParentID: id, Limit: 100}) {
			if err != nil {
				return err
			}
			found = append(found, project)
			if *all {
				if err := walk(project.ID); err != nil {
					return err
				}
			}
		}
		return nil
	}
	if err := walk(parentID); err != nil {
		return err
	}
	return a.print(map[string]any{"projects": found}, func(w io.Writer) {
		table := newTable(w, "ID", "PATH", "DESCRIPTION")
		for _, project := range found {
			table.row(project.ID, project.Path, project.Description)
		}
		table.flush()
	})
}

func (a *app) projectsCreate(args []string) error {
	fs := a.flags("projects create", "<name> [--parent P]", "Create a project at the top level, or inside another")
	parent := fs.String("parent", "", "create it inside this project, by id or path")
	description := fs.String("description", "", "what it holds")
	rest, err := parse(fs, args, 1, 1, "the project's name")
	if err != nil {
		return err
	}
	client, err := a.client()
	if err != nil {
		return err
	}
	request := artifacts.CreateProjectRequest{Name: rest[0], Description: *description}
	if request.ParentID, err = a.projectID(client, *parent); err != nil {
		return err
	}
	made, err := client.CreateProject(a.ctx, request)
	if err != nil {
		return err
	}
	return a.print(made, func(w io.Writer) { fmt.Fprintf(w, "Created project %s (%s).\n", made.Path, made.ID) })
}
