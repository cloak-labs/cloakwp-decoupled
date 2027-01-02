# CloakWP Decoupled

CloakWP Decoupled supplies the WordPress-side services needed by a decoupled
frontend: REST resources, frontend URL mapping, previews, image formatting, and
on-demand cache revalidation.

It does **not** require Advanced Custom Fields or any other third-party plugin.
ACF is an optional integration: when it is installed, a few providers format
ACF values and an `AcfGlobalsRepository` can read ACF Options pages. When it is
absent, those paths no-op.

## Installation

This branch contains the 2.x development API. It requires PHP 8.4, DOM and
Composer. A plain stable install of 0.0.38 uses the older
`CloakWP\DecoupledCMS` bootstrap. Use the matching tag's README for that version.

For a reproducible build from this checkout, run the following in an empty
staging directory with a copy of the source archive, including composer.lock.

```sh
composer install --no-dev --no-interaction --prefer-dist --optimize-autoloader
php tests/catalog-install.php
php tests/provider-install.php
```

Install the built directory (including vendor) as
`wp-content/mu-plugins/decoupled`. Add a top-level MU plugin that requires
`__DIR__ . '/decoupled/cloakwp-decoupled.php'` unless your host already
loads nested MU plugins. Bedrock with an existing Composer root should
load a single dependency tree. The development branches of Core, Block
Parser, Hook Modifiers and Virtual Fields need explicit root allowances.
The consumer fixture in `tests/consumer` shows the exact requirements.

When moving from 0.0.38, disable the previous plugin loader, move the old plugin directory outside the web root and run
`composer remove cloakwp/decoupled` before changing the installer path.
Changing the path during a single update can leave a stale plugin directory.
Check that the old directory is gone and replace the
`CloakWP\DecoupledCMS` bootstrap with the configuration below and set up the
named frontend before init. Verify the globals allowlist and the legacy
`/options` alias in staging. Keep a copy of the old root lock and loader
together for rollback.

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

Menus use WordPress's native navigation APIs. Replace the implementation with
`useMenuRepository()` when a project needs another source.

[ACF Performance](https://github.com/cloak-labs/cloakwp-acf-performance)
indexes local ACF fields by parent for admin and REST requests. When that
plugin is absent, Decoupled keeps its existing REST index. Both respect
`add_filter('cloakwp/acf/index_fields', '__return_false');`. Custom stores
and unsupported queries keep their original behavior. See the
[integration checks](tests/Integration/README.md) for the separate BlockParser
index setting.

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

The unimplemented `/auth/generate` route is no longer registered. On upgrade,
an in-flight browser handoff from the previous transient store expires within
one minute. Start that login again. Existing refresh records keep their format.

### Optional providers

Browser sessions and image discovery are enabled by default for compatibility.
For a content-only installation, remove the two providers before boot.

```php
CMS::getInstance()
  ->removeProvider(\CloakWP\Decoupled\Providers\SessionAuthProvider::class)
  ->removeProvider(\CloakWP\Decoupled\Providers\ImageLibraryProvider::class);
```

Machine authentication, media formatting and signed previews remain available.
The source distribution includes the Composer libraries under
`src/Decoupled/Sessions` and `src/Decoupled/ImageLibrary`. Each can also be
installed from its directory in a separate project. Pass a formatter callable
to `ImageLibrary\Routes::register()`. Use the
`cloakwp/image-library/project_image_meta_keys` and
`cloakwp/image-library/project_subtitle_keys` filters to add portfolio gallery
and location fields. Check the filters before upgrading an existing portfolio.

Composer installs [Media References](https://github.com/cloak-labs/cloakwp-media-references)
with Decoupled. Use `CloakWP\MediaReferences\PostImages::ids($postId)`
for one post. The image library uses the same block reader across a batch of
projects and reads the configured image meta keys from the post cache. Drafts
can group photos for scattering. Only published projects supply public links.
For standalone Image Library installs, call
`CloakWP\Decoupled\ImageLibrary\ProjectImageLookup::registerHooks()` on
write requests to invalidate the index after saves and deletions.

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

Install [ACF Performance](https://github.com/cloak-labs/cloakwp-acf-performance)
to preload signed iframe previews and load forms on selection. With a supported
ACF Pro release, v3 blocks, block preloading and the value-aware block parser,
Gutenberg starts one authenticated request for eligible previews. WordPress reads the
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

To disable signed preview batching, call
`CMS::getInstance()->removeProvider(BlockPreviewPreloadProvider::class)`.
ACF Performance also works with regular ACF previews. Disable its
`Feature::LazyForms` to keep native ACF form loading across the whole site.
Sites without the plugin keep ACF's built-in preview and form requests.

### Opening a saved form

ACF Performance checks edit permissions and the nonce, matches the saved block,
and renders its fields. It owns the Gutenberg selection workaround, partial
forms, inactive groups, deferred repeater rows and native recovery. Its
[README](https://github.com/cloak-labs/cloakwp-acf-performance) covers
version guards, feature switches and repeater settings.

Decoupled supplies signed iframe HTML and limits InnerBlocks definitions to
the layouts used by saved rows through the
`cloakwp/acf-performance/prepare_form` action. The value-aware parser leaves
unsaved data and unknown layouts on the full loading path. With lazy templates
enabled, ACF Abstractions still shows the full Add menu and loads each template
on first use. Set `lazyTemplates(false)` on fields that need eager templates.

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
