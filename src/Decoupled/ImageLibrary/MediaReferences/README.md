# CloakWP Media References

Find the image attachments a WordPress post uses. The library reads saved data
without rendering blocks. It works with PHP 8.2 or later. ACF is optional.

Decoupled and Image Library both include this library. For a standalone install,
copy this directory into your project and use a Composer path repository.

```sh
composer config repositories.media-references path ./packages/MediaReferences
composer require 'cloakwp/media-references:@dev'
```

## Read one post

```php
use CloakWP\MediaReferences\PostImages;

if (current_user_can('edit_post', $postId)) {
    $imageIds = PostImages::ids($postId);
}
```

`ids()` returns a sorted list of unique image attachment IDs. It checks the
featured image, child attachments, ACF image and gallery fields and saved
blocks. It batches attachment reads before checking each ID with
`wp_attachment_is_image()`. A missing post returns an empty list.

The caller controls access to the post and attachments. Apply the site's media
visibility rules before serving an image. An empty `post__in` array lets WordPress
return all posts, so pass `[0]` when a filter matches no images.

## Build an index

When you already have the posts and attachment candidates, read their stored
values directly. These methods return unique positive IDs in encounter order.
They leave attachment validation and access checks to your query.

```php
use CloakWP\MediaReferences\ImageReferences;
use CloakWP\MediaReferences\PostImages;

$resolve = PostImages::fieldResolver();
foreach ($posts as $post) {
    $idsByPost[$post->ID] = ImageReferences::fromBlocks(
        parse_blocks($post->post_content),
        $resolve,
    );
}
```

Use a new resolver for each site and scan. Before it looks up the first saved
field key for a block type, the resolver fires
`cloakwp/media-references/load_block_fields` with the block name. A theme that
loads fields on demand can import that block's schema here. Without ACF,
`fieldResolver()` returns `null`. You can also pass a callable that accepts a
field key and block name and returns a field definition or `false`.

- `fromBlocks()` walks nested blocks, including core images, covers, galleries
  and media-text blocks. It recognises attributes such as `backgroundImageId`
  and `galleryIds`. For saved ACF block data it pairs each value with its field
  key. Set `inferFieldNames: true` for legacy fields such as `manual_images`
  when their schema is unavailable. A resolved field type always takes precedence.
- `fromFields()` accepts the unformatted field objects from
  `get_field_objects($id, false)`. It follows groups, clones, repeaters and
  the selected flexible content layout.
- `fromValue()` accepts a single attachment ID, an attachment array or object,
  or a list of those values.

The reader only sees stored values. It does not expand synced patterns, run
dynamic block queries or search rendered HTML for URLs.
