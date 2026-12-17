# Helix HTML Pipeline

This package contains the common code for `helix-pipeline-service` and `helix-cloudflare-page` for rendering the html response for helix3. it has the following design goals:

- be platform neutral, i.e. not using node or browser specific modules or dependencies.
- +/-0 runtime dependencies (eg. node [crypto](https://nodejs.org/api/crypto.html))
- offer extension interfaces where platform abstraction is required (e.g. reading from S3, sending to SQS)

## Status
[![codecov](https://img.shields.io/codecov/c/github/adobe/helix-html-pipeline.svg)](https://codecov.io/gh/adobe/helix-html-pipeline)
![GitHub Actions Workflow Status](https://img.shields.io/github/actions/workflow/status/adobe/helix-html-pipeline/main.yaml)
[![GitHub license](https://img.shields.io/github/license/adobe/helix-html-pipeline.svg)](https://github.com/adobe/helix-html-pipeline/blob/master/LICENSE.txt)
[![GitHub issues](https://img.shields.io/github/issues/adobe/helix-html-pipeline.svg)](https://github.com/adobe/helix-html-pipeline/issues)
[![semantic-release](https://img.shields.io/badge/%20%20%F0%9F%93%A6%F0%9F%9A%80-semantic--release-e10079.svg)](https://github.com/semantic-release/semantic-release)

## Installation

```bash
$ npm install @adobe/helix-html-pipeline
```
## CUG response headers

Page metadata and matching `metadata.json` patterns can set these response headers:

| Metadata key | HTTP response header |
| --- | --- |
| `http-x-aem-cug-required` | `x-aem-cug-required` |
| `http-x-aem-cug-groups` | `x-aem-cug-groups` |
| `http-x-aem-cug-login-path` | `x-aem-cug-login-path` |

For example, `http-x-aem-cug-required: true` and
`http-x-aem-cug-groups: gold,silver` produce the corresponding response headers.
`http-x-aem-cug-login-path: /login` sets the login path header.
Only these three metadata keys are promoted; no header configuration opt-in is required.
Their values override configured response headers. For Markdown-generated HTML,
normal metadata precedence applies (global, then mapped, then page metadata), and
promoted entries are removed from the HTML output, including plain responses.
Empty values and the explicit metadata clearing value `""` are not promoted.
Values use the same sanitization and 64 KiB limit as configured custom headers.

JSON responses also support matching metadata patterns, including metadata loaded
from configured sources, without changing the JSON payload. Folder-mapped JSON
matches metadata against the original request path. Promotion does not itself
enforce access control; a consuming service must interpret the CUG headers.

## Development

### Build

```bash
$ npm install
```

### Test

```bash
$ npm test
```

### Lint

```bash
$ npm run lint
```
