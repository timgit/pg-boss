# Security policy

## Reporting a vulnerability

Report a vulnerability privately through GitHub. Open the repository's **Security** tab and choose **Report a vulnerability**, or go to https://github.com/timgit/pg-boss/security/advisories/new. Don't open a public issue, pull request or discussion for it.

The report becomes a private draft advisory. Discussion and the fix stay there until a patched release is on npm. The advisory goes public once that release is out. A reporter who wants credit is named on the advisory.

Published advisories are listed at https://github.com/timgit/pg-boss/security/advisories.

## Supported versions

Security fixes ship as a new release of the latest minor version of each package:

| Package | Supported |
|---|---|
| `pg-boss` | latest 12.x release |
| `@pg-boss/dashboard` | latest release |
| `@pg-boss/proxy` | latest release |

Earlier versions don't receive fixes. Upgrade to the latest release for security fixes.
