---
name: release-cvlac-mcp
description: Prepare and publish releases of the cvlac-mcp package to npm and, when requested, Glama. Use for version bumps, package publication, Glama listing or container releases, and the awesome-mcp-servers listing PR.
---

# Release cvlac-mcp

Use this skill from the `cvlac-mcp` repository. Keep a package release, a Glama directory sync, a Glama container release, and an update to the separate `punkpeye/awesome-mcp-servers` PR distinct: they are different operations and do not imply one another.

## Check before preparing a release

- Confirm the working tree and branch, fetch the current `origin` refs, and review the intended changes.
- Compare `package.json`, `package-lock.json`, local tags, and `npm view cvlac-mcp dist-tags.latest versions --json`. Choose a new semver version that is not already published; never assume an old email, local tag, or Glama history is authoritative.
- Decide whether a new package version is warranted by the code or metadata change. A PR badge or a Glama score alone does not require an npm version bump.
- Review `glama.json` and the live Glama listing and score. The score badge in the awesome-mcp-servers PR is satisfied when the listing has an evaluated quality score; verify the current page rather than relying on an old notification.

## Publish to npm

- Update `package.json` and the root version in `package-lock.json` together, and commit the release change to the intended branch.
- Run `npm run build` and `npm test`. The package's `prepublishOnly` repeats both checks during `npm publish`.
- Confirm the active npm identity with `npm whoami`. If the session is authenticated, try plain `npm publish` first: an already-authenticated session may publish without an OTP, so do not add `--otp` by default.
- If npm explicitly returns `EOTP`, a current authenticator code may be required for that publish attempt. Never ask the user to share the code in chat; have them enter it locally or complete the publish in their own authenticated terminal. A `401` means the session needs authentication, not an OTP retry.
- Publish only after the package contents and version are reviewed. npm may require interactive 2FA or a suitably configured trusted publisher/token; do not expose credentials in logs.
- Verify the exact version with `npm view cvlac-mcp@<version> version dist.tarball` after publishing.
- If the registry still returns `404` or the old dist-tag immediately after a successful publish, wait a couple of minutes and query again before diagnosing failure; do not bump the version because of propagation delay.

## Glama

- For a directory entry or badge, confirm the server is indexed and its score exists. Use the Glama listing's sync control if the GitHub source is stale; Glama also syncs periodically.
- A Glama container release is separate from npm and GitHub releases. If one is requested or required, confirm maintainer access, configure the server's Dockerfile/build spec and environment-variable schema in Glama, deploy a build test, verify it starts and answers MCP introspection, then create and verify the Glama release and score.
- Do not create a Glama release merely to satisfy the awesome-mcp-servers badge when a valid quality score is already present.

## Update the awesome-mcp-servers PR

- The PR targets `punkpeye/awesome-mcp-servers`, not this repository's `origin`. Use a separate checkout of that repository and its PR branch.
- Fetch the current target `main`, merge or rebase it into the PR branch, and resolve conflicts while retaining the cvlac-mcp entry and other upstream entries.
- Check the Glama badge path and description, run the upstream submission checks, inspect the final PR diff, then push the PR branch and verify the conflict status and checks on GitHub.
- Do not merge the PR unless the user explicitly asks.

## External actions

Prepare and verify changes before publishing or updating external services. Treat npm publication and a Glama release as separate public actions; perform only the operations the user requested, and get any required final approval after presenting the concrete versions and release details.
