# Contributing

Open an issue with the workflow change or a reproducible bug. Include the
host and version when behavior depends on the host. Use small, focused
changes and keep the core usable on a single provider.

With Node.js 22 or newer, run these checks before opening a pull request:

```sh
node --test
node scripts/validate-skill.mjs
```

Add tests for new script behavior. For instructions, walk through the
affected steps and report which host you used. Keep examples portable and
use synthetic log records in tests.

Use conventional commit messages such as `fix: handle missing usage data`.
Describe the current and proposed behavior in the pull request's
**Before / After** section. Attach before and after screenshots for visual changes.

## Release checklist

- [ ] Enable private vulnerability reporting in the repository settings and
  confirm that **Report a vulnerability** appears under **Security → Advisories**.

See the [code of conduct](CODE_OF_CONDUCT.md) and [security policy](SECURITY.md).
