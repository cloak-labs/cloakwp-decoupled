<?php

use CloakWP\Decoupled\CMS;
use CloakWP\Decoupled\Services\PreviewToken;
use CloakWP\Decoupled\Services\PreviewUrlHandler;

if (getenv('CLOAKWP_TEST_SITE') !== 'disposable' || home_url() !== 'http://example.test') {
  throw new RuntimeException('Run only on a disposable WordPress installation.');
}
$author = get_users(['role' => 'administrator', 'number' => 1])[0];
wp_set_current_user($author->ID);
$parent = wp_insert_post(['post_type' => 'page', 'post_title' => 'About', 'post_status' => 'publish'], true);
$child = wp_insert_post([
  'post_type' => 'page', 'post_title' => 'Team', 'post_status' => 'publish', 'post_parent' => $parent,
  'post_content' => '<!-- wp:paragraph --><p>Team</p><!-- /wp:paragraph -->',
], true);
if (is_wp_error($child) || is_wp_error($parent)) {
  throw new RuntimeException('Could not create the nested page.');
}
update_post_meta($child, 'fixture', 'keep');
$urls = new PreviewUrlHandler(new PreviewToken(static fn() => 'local-fixture'));
$frontend = CMS::getInstance()->getFrontend('website');
$revision = _wp_put_post_revision($child);
foreach ([get_post($child), $revision] as $post) {
  parse_str(parse_url($urls->forPost($frontend, $post), PHP_URL_QUERY), $query);
  if ((int) $query['postId'] !== $child || (int) $query['revisionId'] !== (is_int($post) ? $revision : 0)
      || $query['pathname'] !== '/about/team/') {
    throw new RuntimeException('The preview lost the child page identity.');
  }
}
echo $child;
