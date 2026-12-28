<?php

/** Use a copy of an existing page. The fixture blocks exist only in this process. */
use CloakWP\Decoupled\Blocks\SavedBlockPreviews;
use CloakWP\Decoupled\CMS;

$page = get_posts(['post_type' => 'page', 'posts_per_page' => 1, 'cloakwp_virtual_fields' => false])[0] ?? null;
if (!$page || !function_exists('acf_register_block_type')) {
  throw new RuntimeException('A published page and ACF Pro are required.');
}
$fixture = clone $page;
$original = $GLOBALS['post'] ?? null;
$callback = [CMS::getInstance(), 'renderBlockIframePreview'];
foreach (['fixture-preview' => $callback, 'fixture-custom' => '__return_empty_string'] as $name => $render) {
  acf_register_block_type([
    'name' => $name, 'title' => $name, 'acf_block_version' => 3, 'render_callback' => $render,
  ]);
}

$block = '<!-- wp:acf/fixture-preview {"name":"acf/fixture-preview","data":{"label":"Saved"}} /-->';
$fixture->post_content = '<!-- wp:group -->' . $block . '<!-- /wp:group -->';
$entries = SavedBlockPreviews::forPost($fixture);
$entry = reset($entries);
if (count($entries) !== 1 || $entry['form'] !== '' || !str_contains($entry['html'], 'block-preview-iframe')
  || !str_contains($entry['html'], 'data-cloakwp-deferred-form="' . key($entries) . '"')
  || !str_contains($entry['html'], 'block_' . key($entries)) || !str_contains($entry['html'], 'token=')) {
  throw new RuntimeException('Expected one signed preview without a form.');
}
$complete = SavedBlockPreviews::forPost($fixture, ['acf/fixture-preview']);
$first = reset($complete);
if (empty($first['form']) || str_contains($first['html'], 'data-cloakwp-deferred-form')
  || !str_contains($first['html'], 'block-preview-iframe')) {
  throw new RuntimeException('Expected ACF to preload the full form for the configured block.');
}
if (($GLOBALS['post'] ?? null) !== $original) {
  throw new RuntimeException('Rendering changed the current post.');
}

foreach ([
  $block . $block . $block,
  '<!-- wp:query -->' . $block . '<!-- /wp:query -->',
  str_replace('fixture-preview', 'fixture-custom', $block),
  '<!-- wp:acf/fixture-preview {"name":"acf/fixture-preview","data":{}} /-->',
] as $excluded) {
  $fixture->post_content = $excluded;
  if (SavedBlockPreviews::forPost($fixture) !== []) {
    throw new RuntimeException('Expected native ACF handling.');
  }
}
echo "Saved preview and fallback checks passed.\n";
