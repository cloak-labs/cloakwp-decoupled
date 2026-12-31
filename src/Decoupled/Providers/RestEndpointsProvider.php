<?php

declare(strict_types=1);

namespace CloakWP\Decoupled\Providers;

use CloakWP\Core\Rest\RestApi;
use CloakWP\Core\Rest\Route;
use CloakWP\Decoupled\CMS;
use CloakWP\Decoupled\Rest\Handlers\GetFrontpage;
use CloakWP\Decoupled\Rest\Handlers\GetGlobal;
use CloakWP\Decoupled\Rest\Handlers\GetMenu;
use CloakWP\Decoupled\Rest\Handlers\ListGlobals;
use CloakWP\Decoupled\Rest\Handlers\ListMenus;

final class RestEndpointsProvider implements ServiceProvider
{
  public function register(CMS $cms): void
  {
  }

  public function boot(CMS $cms): void
  {
    if (!$cms->context()->isRest()) {
      return;
    }

    $menuRepository = $cms->menuRepository();
    $globalsRepository = $cms->globalsRepository();
    $globalsExposure = $cms->globalsExposure();

    RestApi::make('cloakwp')
      ->routes([
        Route::get('/menus', new ListMenus($menuRepository))
          ->public()
          ->args([
            'location' => [
              'type' => 'string',
              'required' => false,
              'sanitize_callback' => 'sanitize_key',
            ],
          ]),
        Route::get('/menus/(?P<menu_slug>[a-zA-Z0-9-]+)', new GetMenu($menuRepository))
          ->public()
          ->args([
            'menu_slug' => [
              'type' => 'string',
              'required' => true,
              'sanitize_callback' => 'sanitize_title',
            ],
          ]),
        Route::get('/frontpage', new GetFrontpage())->public(),
        Route::get('/globals', new ListGlobals($globalsRepository, $globalsExposure))->public(),
        Route::get('/globals/(?P<global_slug>[a-zA-Z0-9_-]+)', new GetGlobal($globalsRepository, $globalsExposure))
          ->public()
          ->args([
            'global_slug' => [
              'type' => 'string',
              'required' => true,
              'sanitize_callback' => 'sanitize_key',
            ],
          ]),
        // Pre-2.0 path. Keep serving the same payload so ISR deploys still
        // calling wpClient.options() continue to receive site-wide fields.
        Route::get('/options', new ListGlobals($globalsRepository, $globalsExposure))->public(),
        Route::get('/options/(?P<option_slug>[a-zA-Z0-9_-]+)', new GetGlobal($globalsRepository, $globalsExposure))
          ->public()
          ->args([
            'option_slug' => [
              'type' => 'string',
              'required' => true,
              'sanitize_callback' => 'sanitize_key',
            ],
          ]),
      ])
      ->register();
  }
}
