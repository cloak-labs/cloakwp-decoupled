# Changelog

## Unreleased

### Added
- Use the bundled `cloakwp/media-references` library to find images in saved blocks, ACF fields or a whole WordPress post.
- Restore `/cloakwp/options` and `/cloakwp/options/{option_slug}` as aliases of `/cloakwp/globals` so ISR deploys still calling the pre-2.0 path keep receiving site-wide fields.
- Contract tests covering `/globals` vs `/options` payload parity, empty/unexposed error codes, nested ACF shapes, and the legacy `option_slug` parameter.
- GitHub Actions workflow at `.github/workflows/test.yml` (globals contract + PHPUnit).

### Changed
- Image Library reads nested gallery, cover and media-text blocks and resolves ACF field types on demand. Unrelated block IDs, layout values and numeric lists no longer count as images.
- When a draft and a published project share a photo, the draft can still group photos for scattering. The public link points to the published project. Project saves and deletions clear both mappings.
- Menu item `title`, `attr_title`, and `description` decode HTML entities (e.g. `&#038;` → `&`) so decoupled frontends render ampersands as plain text.
- ACF Page Link fields also emit relative internal URLs, including the shared theme's Link group preset and fields with multiple selections.
- ACF Link fields now also recognize WordPress home URLs and normalize raw parsed block values, including nested groups, repeaters, and flexible content, while preserving titles and targets.
- Internal `core/button` links in structured block data now use relative paths, matching known frontend/deployment URLs and the current WordPress home URL while preserving queries, fragments, and external links.
- Globals contract tests and docs use generic slugs; field names are application-defined, not part of this package's API.
- `?relative_images=1` now also rewrites ACF **file** field URLs (videos, PDFs, etc.) to path-only srcs, including nested Gutenberg-stored attachment arrays that skip `format_value`.

## 2.0.0

### Breaking
- `CloakWP\DecoupledCMS` → `CloakWP\Decoupled\CMS`
- `CloakWP\DecoupledFrontend` → `CloakWP\Decoupled\Frontend`
- `CMS` no longer extends Core and no longer auto-applies agency admin/Yoast opinions in the constructor.
- `enabledCoreBlocks()` → `allowedCoreBlocks()`
- Boot is delayed to `init` priority 20 so application code can finish registering resources first (not because ACF is required).
- JWT authentication and Eloquent menus are no longer required dependencies.
- A frontend is now required and configuration freezes after boot.
- Globals (site-wide fields) are denied until explicitly exposed via `exposeGlobals()` / `exposeAllGlobals()`. REST path is `/cloakwp/globals`.
- ACF is optional. Globals default to an empty repository; use `useGlobalsRepository(new AcfGlobalsRepository())` when reading ACF Options pages.
- Block previews and ISR requests use signed payloads instead of query secrets.

### Added
- Provider-based architecture under `CloakWP\Decoupled\Providers\`.
- Swappable contracts: `ImageFormatter`, `AuthProvider`, `MenuRepository`, `GlobalsRepository`, `FrontendResolver`.
- Native WordPress menu repository and invokable Core REST handlers.
- Batched ISR requests with verified responses and per-site WP-Cron retries.
- Provider replacement, removal, and ordering APIs.
- Unit tests for lifecycle, contexts, endpoint policies, preview tokens, ISR,
  multisite queues, CORS, and image global-state safety.
