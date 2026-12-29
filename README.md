# CloakWP Decoupled

CloakWP Decoupled supplies the WordPress-side services needed by a decoupled
frontend: REST resources, frontend URL mapping, previews, image formatting, and
on-demand cache revalidation.

It does **not** require Advanced Custom Fields or any other third-party plugin.
ACF is an optional integration: when it is installed, a few providers format
ACF values and an `AcfGlobalsRepository` can read ACF Options pages. When it is
absent, those paths no-op.

## Installation

```bash
composer require cloakwp/decoupled
```

The Composer package type is `wordpress-muplugin`. It's recommended to load it with `roots/bedrock-autoloader`. Other WordPress installations need an
MU-plugin loader that requires `decoupled/cloakwp-decoupled.php`.

The repository can also be installed as a traditional plugin under a folder
named `decoupled`.

## Basic configuration

Configure the CMS from a theme or application bootstrap:

```php
use CloakWP\Core\Enqueue\Stylesheet;
use CloakWP\Decoupled\CMS;
use CloakWP\Decoupled\Frontend;

CMS::getInstance()
  ->frontends([
    Frontend::make('website', $frontendUrl)
      ->authSecret(CLOAKWP_AUTH_SECRET)
      ->deployments([$stagingUrl])
      ->revalidateEntriesOnSave(),
  ])
  ->assets([
    Stylesheet::make('editor-styles')
      ->hooks(['enqueue_block_assets'])
      ->adminOnly()
      ->src(get_theme_file_uri('/assets/css/editor.css')),
  ]);
```

At least one frontend is required. Configuration is collected before WordPress
`init`; the CMS boots at priority 20 so **application code** can finish
registering resources (content types, menus, REST routes, field groups, blocks)
first. Configuration is immutable after boot.

## Multisite

CMS instances are isolated by WordPress site ID. `CMS::getInstance()` resolves
the current site.

Long-running multisite jobs can configure another site before booting it:

```php
switch_to_blog($siteId);

$cms = CMS::forSite($siteId, scheduleBoot: false)
  ->frontends([
    Frontend::make('website', $frontendUrl),
  ]);

$cms->boot();
```

## Frontends

Each `Frontend` has a stable key and public URL. Optional configuration includes:

- `apiBasePath()` and `apiRouterBasePath()` for frontend API routing
- `apiRouteUrl()` when API traffic uses a different origin
- `deployments()` for additional cache-revalidation targets
- `authSecret()` for signed server-to-server requests
- `blockPreviewPath()` and `previewTokenTtl()` for editor previews
- `revalidationTimeout()` for outbound cache-revalidation requests
- `revalidateEntriesOnSave()` to revalidate an entry when it is saved

Retrieve frontends with `getActiveFrontend()`, `getFrontend($key)`, or
`getFrontends()`.

Internal `core/button` URLs in Block Parser's structured `attrs.url` output
become root-relative paths, including buttons nested in `core/buttons` or
synced patterns. The active frontend URL, its configured `deployments()`, and
the current WordPress `home_url()` are recognized as internal bases. Query
strings and fragments are preserved; external URLs, `mailto:`, and `tel:`
links keep their original values. Saved editor content is unchanged.

ACF Link and Page Link fields use the same internal bases in REST responses (including globals)
and parsed ACF block data. Both array and URL return formats are supported;
link titles and targets are preserved. Nested groups, repeaters, and flexible
content layouts are handled using registered field definitions, so image, file,
and other URL fields are unaffected.

This includes the `page_link` field inside the shared theme's Link group preset
(`type`, `internal`, `custom`, `target`) and Page Link fields with multiple URLs.

Use the `cloakwp/relative_frontend_urls` filter to add other internal bases,
such as a production URL still stored in content copied to a local environment.

## REST resources

The package registers:

- `/wp-json/cloakwp/frontpage`
- `/wp-json/cloakwp/menus`
- `/wp-json/cloakwp/menus/{menu_slug}`
- `/wp-json/cloakwp/globals`
- `/wp-json/cloakwp/globals/{global_slug}`
- `/wp-json/cloakwp/options` (alias of `/globals`)
- `/wp-json/cloakwp/options/{option_slug}` (alias of `/globals/{global_slug}`)
- `/wp-json/cloakwp/auth/authorize`
- `/wp-json/cloakwp/auth/establish-session`
- `/wp-json/cloakwp/auth/establish-logout`
- `/wp-json/cloakwp/auth/logout`
- `/wp-json/cloakwp/auth/generate` (reserved; returns 501)

Menus use WordPress's native navigation APIs. Replace the implementation with
`useMenuRepository()` when a project needs another source.

When ACF is active, REST requests index its native local-field registry by parent
before schema construction and field extraction. Field loaders, formatting
callbacks, and value hooks still run normally. Registry edits invalidate the
index; custom stores and unsupported queries use their original behavior. Opt
out with `add_filter('cloakwp/acf/index_fields', '__return_false');` or remove
`AcfPerformanceProvider` before boot. See [the integration checks](tests/Integration/README.md)
for coverage and the separate BlockParser index setting.

## Globals

**Globals** are site-wide values any page might need. They are not a
WordPress `get_option()` dump, not per-entry post meta, and not ACF-specific
(though ACF Options pages are a common source). Field names are defined by
the application; this package only stores, filters, and serves them.
They exist so the frontend can load one shared payload (often alongside menus)
instead of repeating that content on every document.

`/cloakwp/options` is a compatibility alias of `/cloakwp/globals` (same
exposure rules) for frontends still calling `wpClient.options()`.

Nothing is public until you expose it. Pass the slugs your project actually
stores:

```php
CMS::getInstance()->exposeGlobals([
  'site',
  'theme',
]);

// Appropriate only when every global field is public content.
CMS::getInstance()->exposeAllGlobals();
```

The default globals repository is empty. Plug in a source with
`useGlobalsRepository()`. Projects that store this data in ACF Options pages
can use the bundled adapter:

```php
use CloakWP\Decoupled\Repositories\AcfGlobalsRepository;

CMS::getInstance()->useGlobalsRepository(new AcfGlobalsRepository());
```

## Authentication

CloakWP splits auth into two jobs:

1. **Machine REST** (drafts, writes): WordPress Application Passwords on the
   Next.js server. Send HTTP Basic from server-only env vars
   `WP_APPLICATION_USER` and `WP_APPLICATION_PASSWORD`. Never put these in a
   browser bundle. Create one with:

   ```bash
   wp user application-password create admin "CloakWP Next" --porcelain
   ```

2. **Editor sessions / AdminBar**: a Next.js BFF session (`cloakwp_at` /
   `cloakwp_rt` httpOnly cookies plus a paint-only `cloakwp_ui` hint) plus a
   one-time `establish-session` handshake that calls `wp_set_auth_cookie()` so
   `/wp-admin` recognizes the same login.

Session endpoints are secret-gated with `X-CloakWP-Secret`, using
`CLOAKWP_SESSION_SECRET` or falling back to `CLOAKWP_AUTH_SECRET` / the
frontend `authSecret()`. Password grants call `wp_authenticate()` so 2FA
plugins can hook `authenticate`. Refresh tokens are hashed, rotated on every
use, and revoked on CloakWP logout, WordPress `wp_logout` (including the
wp-admin Log Out link), and password change. WordPress logout redirects to
the frontend `/api/cloakwp/auth/logout` endpoint so the decoupled frontend session cookies are cleared
on the same trip. `wp_safe_redirect()` only allows the CMS host by default; CloakWP adds
each configured frontend host to `allowed_redirect_hosts` so that hop is not stripped.

`GET /cloakwp/auth/generate` and `LoginForm strategy="redirect"` are reserved
for a later SSO/2FA bounce through `wp-login.php`. They are not implemented.

### Legacy JWT machine auth

Deployed frontends may still send `Authorization: Bearer $WP_JWT` from the
optional `cloakwp/jwt-auth` package. Keep `JwtAuthProvider` selected until
every site has application-password env vars and a production redeploy.
CloakWP session access tokens are verified first; jwt-auth Bearers still work
afterward. Removing jwt-auth is a follow-up sweep, not this release.

```php
use CloakWP\Decoupled\Auth\JwtAuthProvider;

CMS::getInstance()->useAuth(
  new JwtAuthProvider(expirationSeconds: 3600),
);
```

Selecting `JwtAuthProvider` without `cloakwp/jwt-auth` installed throws an
actionable exception. Custom integrations can implement `AuthProvider` and pass
it to `useAuth()`. Preview/ISR HMAC (`CLOAKWP_AUTH_SECRET`) is unchanged.

## Image formatting

Registered attachments include each available size's URL, width, and height,
plus alt text, caption, and title where present.

When ACF is active, image and gallery field values are formatted with the same
pipeline. Unknown external image URLs are returned as URLs without fetching
them from the WordPress server. This avoids server-side requests to untrusted
hosts.

Replace the formatter with `useImageFormatter()`.

## Preloading saved block previews

Decoupled preloads saved CloakWP iframe previews by default on ACF Pro 6.8
with v3 blocks, block preloading and the value-aware block parser. Gutenberg
starts one authenticated request for eligible previews. WordPress reads the
saved post, checks edit permission and signs each iframe.

Forms load on first selection. To have a frequently edited block ready on
page open, replace the provider before the CMS boots. A large form in this
request can delay every preview.

```php
use CloakWP\Decoupled\Providers\BlockPreviewPreloadProvider;

CMS::getInstance()->replaceProvider(
  BlockPreviewPreloadProvider::class,
  new BlockPreviewPreloadProvider(preloadForms: ['acf/hero']),
);
```

To keep ACF’s normal requests for a site, call
`CMS::getInstance()->removeProvider(BlockPreviewPreloadProvider::class)`.
Other ACF versions, custom callbacks, identical saved copies, post-meta
blocks, automatic inline editing and query loops keep native handling.
A failed or late preview batch leaves ACF in control.

### Opening a saved form

The editor sends the post, saved block identifier, block name and current
client ID to `cloakwp_block_form`. The handler checks ACF’s nonce and post
permissions, finds the single matching block in the current saved post and
renders ACF controls. The browser never supplies the field schema or values
to this endpoint.

On WordPress 7.1, Gutenberg can treat a missing section ID as selected
before the first click. If both ends of the selection are empty and that
comparison succeeds, Decoupled sets both IDs to null. This keeps unrelated
pattern controls out of the inspector. Existing selections stay intact.

When a repeater or flexible content field follows independent controls,
the response sends those controls first. Both parts travel in one request
as newline-delimited JSON. Servers that buffer the response deliver both
parts together. Compression depends on the host and browser. ACF initializes
each section and serializes edits once the complete form is available.
Opening an unchanged form avoids an extra validation request. Subsequent
edits still use native ACF validation and the existing preview iframe.

With [ACF Abstractions](https://github.com/cloak-labs/acf-abstractions/pull/1),
the editor can also defer inactive layout controls. When a saved choice
hides a top-level group, WordPress sends its wrapper and conditional rule.
Selecting another layout fetches the newly visible groups together. Later
switches reuse the same controls, including unsaved values. While the
controls load, Gutenberg waits to save the complete form.

For [repeaters with row summaries](https://github.com/cloak-labs/acf-abstractions/blob/dev/docs/inner-blocks.md#collapsed-repeater-rows),
the editor imports the row helper on first selection. WordPress sends row
handles and field names. Gutenberg supplies the saved values. Expanding or
duplicating a row requests its controls, and Add requests the blank template
once per mounted form. The same endpoint checks permissions and resolves
each row against the original saved block. Moving or deleting a collapsed
row needs no row request. Other repeaters keep their existing behavior.

When a form with row summaries starts with independent radio buttons or
button groups, WordPress can render those choices before loading the nested
fields. It uses the keys in a single local field group and ACF’s normal field
loader. Multiple groups, top-level clones, custom list filters and dependent
choices use the full field list before streaming. Neither path requests the
form before selection.

For edits from the mounted form, ACF still checks permissions, validates the
fields and refreshes the preview. The editor reuses its existing field
headings and controls. A change from outside the form, such as Undo, uses
ACF’s normal response. An older version of ACF Abstractions keeps every
group in the initial form.

A stale block or a failed stream falls back to ACF. On an interrupted stream,
the editor keeps the fields already mounted. When upgrading ACF, check the
preload format, expanded editor, switch widths and early edits before
enabling this integration for the new version.

With [lazy InnerBlocks templates](https://github.com/cloak-labs/acf-abstractions/blob/dev/docs/inner-blocks.md#editor-templates),
the Add block menu retains every choice. Unused layouts load their controls
on first Add. Use `lazyTemplates(false)` for fields that require complete
definitions up front.

If the frontend redirects to a trailing slash, configure the canonical path
with `->blockPreviewPath('preview-block', trailingSlash: true)` to skip a
redirect in each iframe.

## Preview URLs

Define a shared signing secret:

```php
define('CLOAKWP_AUTH_SECRET', '…');
```

Post and block-preview URLs contain an HMAC-signed token rather than the raw
secret. Tokens carry a preview key, pathname, and expiry; the default lifetime
is 12 hours. Configure it with `Frontend::previewTokenTtl()`.

The frontend must verify the token, expiry, pathname, and preview key. Editor
iframe messaging should also validate the exact origin, source window, message
type, and preview key (CloakWP's JS packages solve all of this).

Block-preview iframes use a compact placeholder height until the frontend
reports its rendered content height. Blocks whose layout depends on viewport
height can opt into a one-editor-screen bootstrap in `block.json`:

```json
{
  "cloakwp": {
    "previewInitialHeight": "viewport"
  }
}
```

## Cache revalidation

Trigger revalidation explicitly:

```php
CMS::getInstance()
  ->getActiveFrontend()
  ->revalidatePaths([$entryId, '/portfolio', '/']);
```

The package sends one blocking JSON `POST` per unique deployment. Requests use:

- `X-CloakWP-Timestamp`: the current Unix timestamp
- `X-CloakWP-Signature`: HMAC-SHA256 of `<timestamp>.<raw-body>`
- `{ "paths": [...] }`: the request body

The frontend returns `{"ok":true,"results":[...]}` only when every path
revalidates. Failed requests are stored in a per-site WordPress option and
retried through WP-Cron with bounded exponential backoff.

The package does not infer behavior from an environment name. Applications can
pause outbound requests explicitly without blocking REST:

```php
CMS::getInstance()->pauseOutboundRevalidation();
```

Public REST lockdown is a separate opt-in:

```php
CMS::getInstance()->enableRestMaintenanceLockdown();
```

## Providers and replacements

`CMS` is a composition root. Behavior is divided into providers for configured
resources, REST endpoints, previews, image formatting, CORS, URL rewriting, and
revalidation.

ACF-only filters (image/gallery formatting, REST link rewriting, relational
post-query args, the virtual `acf` field on REST documents, Gutenberg block
preview scripts) attach only when the ACF plugin is active (`get_field` exists).

Use `withProviders()`, `replaceProvider()`, `removeProvider()`,
`moveProviderBefore()`, and `moveProviderAfter()` before boot to change the
provider collection.
