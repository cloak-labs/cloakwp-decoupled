#!/usr/bin/env bash
set -euo pipefail

# Only run against the disposable database created by the CI job.
[[ "${CLOAKWP_TEST_SITE:-}" == disposable ]]
root=$(git rev-parse --show-toplevel)
fixtures="$root/tests/consumer"
site=$(mktemp -d)
cleanup() {
  if [[ -n "${server:-}" ]]; then kill "$server" || true; fi
  rm -rf "$site"
}
trap cleanup EXIT
cd "$site"
wp core download --skip-content --version="${WP_VERSION:-latest}"
wp config create --dbname=cloakwp_test --dbhost=127.0.0.1:3306 --dbuser=fixture --dbpass=fixture --skip-salts
wp core install --url=http://example.test --title=Fixture --admin_user=fixture \
  --admin_email=fixture@example.test --admin_password=fixture --skip-email
wp rewrite structure '/%postname%/'
mkdir -p candidate wp-content/mu-plugins
git -C "$root" archive HEAD | tar -x -C candidate

if [[ "${1:-fresh}" == upgrade ]]; then
  echo '{"name":"cloakwp/legacy-test","config":{"allow-plugins":{"composer/installers":true,"franzl/studio":false}}}' > composer.json
  composer require cloakwp/decoupled:0.0.38 --no-scripts --no-interaction --prefer-dist
  test -d wp-content/plugins/decoupled
  # Remove the old installation before switching the installer path.
  mv wp-content/plugins/decoupled "$site/previous-plugin"
  composer remove cloakwp/decoupled --no-scripts --no-interaction
  test ! -e wp-content/plugins/decoupled
fi

cp "$fixtures/composer.json" .
composer update --no-dev --no-interaction --no-scripts --prefer-dist
test -f wp-content/mu-plugins/decoupled/cloakwp-decoupled.php
test ! -L wp-content/mu-plugins/decoupled
cp "$fixtures/bootstrap.php" wp-content/mu-plugins/consumer.php
id=$(wp eval-file "$fixtures/page.php")
[[ "$id" =~ ^[0-9]+$ ]]
php -S 127.0.0.1:8898 index.php > "$site/server.log" 2>&1 &
server=$!
curl --retry 4 --retry-connrefused -fsS -H 'Host: example.test' \
  "http://127.0.0.1:8898/wp-json/wp/v2/pages/$id?clean=true&_fields=pathname,blocks_data,meta,title" \
  | php "$fixtures/verify.php"
