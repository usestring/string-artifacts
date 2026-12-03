# Working on String Artifacts

These rules are for anyone changing this repository, people and coding agents alike. Building, testing and pull
requests are in [`CONTRIBUTING.md`](CONTRIBUTING.md).

## Everything here is public

- Every file in this repository is published as it is. Write each one for someone outside who runs an instance of
  their own.
- Describe the product in one-team terms: a deployment is one team, which everyone who signs in joins. Call the
  `org` visibility "My team", as the Share menu does. API names such as `organization_id` and `/api/v1/org/…` stay
  as they are.
- In examples, use `example.com` hosts, such as `https://artifacts.example.com` and
  `https://artifacts-content.example.com`, and made-up people, teams and services.
- Never name a customer, a colleague, an internal ticket or service, or the hosts, accounts, organization ids or
  settings of a particular deployment, the one you work on included.
- Notes about one deployment belong with that deployment's own configuration, outside this repository.

## Docs

- [`README.md`](README.md) is the front door: what this is, a quickstart, connecting agents, the team model, and
  pointers into [`docs/`](docs/). Reference material lives in `docs/`, one topic to a page.
- When behaviour changes, update the page that describes it, and
  [`docs/security-model.md`](docs/security-model.md) when a boundary moves.
- Link to a section by its heading's anchor. Renaming a heading breaks the links to it, so fix them in the same
  change.
