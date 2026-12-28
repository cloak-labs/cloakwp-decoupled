import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../../js/block-preview-preload.js", import.meta.url), "utf8");

function editor(response, reply = { success: true, data: { clientId: "cards", form: "fields" } }) {
  const hooks = new Map();
  const add = (name, handler) => hooks.set(name, handler);
  const cache = { preloadedBlocks: { existing: { form: "native" } } };
  const requests = [];
  const fallback = [];
  const url = "/wp-admin/admin-ajax.php";
  const toggle = { render: () => "native" };
  let cleanup;
  let opened = 0;
  cache.ajaxurl = url;
  cache.acf_version = "6.8.10";
  vm.runInNewContext(source, {
    getComputedStyle: (element) => element.style,
    AbortController,
    URLSearchParams,
    fetch: async (url, options) => {
      requests.push({ url, ...options });
      return { ok: true, json: () => reply };
    },
    jQuery: {
      param(data) {
        cache.data = data;
        return new URLSearchParams({ action: data.action }).toString();
      },
      ajaxTransport: add,
      ajax(original) {
        fallback.push(original);
        return {
          done(fn) {
            fn({ native: true });
            return this;
          },
          fail() {},
        };
      },
    },
    window: { cloakwpBlockPreviews: Promise.resolve(response) },
    acf: {
      prepareForAjax: (data) => ({ ...data, nonce: "nonce", post_id: 7 }),
      getFieldType: () => ({ prototype: toggle }),
      addAction: add,
      addFilter: add,
      get: (key) => cache[key],
      set: (key, value) => (cache[key] = value),
    },
    wp: {
      hooks: { addFilter: (key, name, handler) => add(key, handler) },
      element: {
        createElement: (component, props) => component(props),
        useState: () => [opened, (update) => (opened = update(opened))],
        useEffect: (effect) => {
          cleanup = effect() || cleanup;
        },
        useMemo: (compute) => compute(),
      },
    },
  });
  return {
    cache,
    requests,
    fallback,
    toggle,
    unmount: () => cleanup?.(),
    transport(overrides = {}) {
      return hooks.get("+json")(
        { url, type: "POST" },
        {
          data: {
            ...cache.data,
            cloakwp_deferred_form: undefined,
            query: { form: true, preview: true, validate: false },
            ...overrides,
          },
        },
      );
    },
    prepare: hooks.get("prepare"),
    request: hooks.get("prepare_for_ajax"),
    preview: hooks.get("blocks/preview/render"),
    edit: hooks.get("editor.BlockEdit")((props) => props.attributes),
  };
}

const response = { success: true, data: { existing: {}, saved: { html: "saved", form: "" } } };

test("saved previews supplement ACF without replacing native forms", async () => {
  const { prepare, cache } = editor(response);
  await prepare();
  assert.equal(cache.preloadedBlocks.existing.form, "native");
  assert.equal(cache.preloadedBlocks.saved.html, "saved");
});

test("failed or late preloads leave ongoing edits alone", async () => {
  for (const result of [null, { success: false }, response]) {
    const { prepare, request, cache } = editor(result);
    const original = cache.preloadedBlocks;
    const loading = prepare();
    if (result?.success) request({ action: "acf/ajax/fetch-block" });
    await loading;
    assert.equal(cache.preloadedBlocks, original);
  }
});

test("a preloaded form keeps its original attributes on selection", () => {
  const { edit, preview } = editor(response);
  const html = '<iframe data-cloakwp-preview-key="block_hero"></iframe>';
  preview(html, true);
  const attributes = { name: "acf/hero" };
  const selected = { attributes, clientId: "hero", name: attributes.name, isSelected: true };
  edit(selected);
  assert.equal(edit(selected), attributes);
});

test("only the selected block with a deferred form needs a fresh reference", () => {
  const { edit, preview } = editor(response);
  const attributes = Object.freeze({ name: "acf/hero" });
  const props = { attributes, clientId: "hero", name: attributes.name, isSelected: false };
  const html = '<iframe data-cloakwp-deferred-form="hero"></iframe>';
  assert.equal(preview(html, true), html);
  assert.equal(edit(props), attributes);
  assert.equal(edit({ ...props, clientId: "other", isSelected: true }), attributes);
  const selected = { ...props, isSelected: true };
  edit(selected);
  const next = edit(selected);
  assert.notEqual(next, attributes);
  assert.equal(next.name, attributes.name);
});

function selectCards(ui) {
  ui.preview('<iframe data-cloakwp-deferred-form="cards"></iframe>', true);
  const props = {
    clientId: "cards",
    name: "acf/cards",
    context: { postId: 7 },
    attributes: { name: "acf/cards", hasAcfError: false },
  };
  ui.edit(props);
  assert.equal(ui.requests.length, 0);
  ui.edit({ ...props, isSelected: true });
}

function complete(transport) {
  return new Promise((resolve) =>
    transport.send({}, (status, message, response) => resolve(response.json)),
  );
}

test("only the matching first selection reuses the form and mounted preview", async () => {
  const ui = editor(response);
  selectCards(ui);
  assert.equal(ui.requests.length, 1);
  assert.equal(ui.requests[0].url, ui.cache.ajaxurl);
  assert.equal(ui.cache.data.cloakwp_deferred_form, 1);
  assert.deepEqual(Object.keys(ui.cache.data.query), ["form"]);
  assert.equal(ui.cache.data.query.form, true);
  assert.equal(ui.cache.data.block, '{"name":"acf/cards"}');
  assert.equal(ui.transport({ clientId: "other" }), undefined);
  assert.equal(ui.transport({ cloakwp_preview_refresh: true }), undefined);
  const reply = await complete(ui.transport());
  assert.equal(reply.data.form, "fields");
  assert.match(reply.data.preview, /data-cloakwp-preview-key="block_cards"/);
  assert.equal(ui.transport(), undefined);
  assert.equal(ui.fallback.length, 0);

  const render = (blockId, display) => {
    const form = { dataset: { blockId }, querySelector: () => ({ style: { display } }) };
    return ui.toggle.render.call({ $el: [{ closest: () => form }] });
  };
  assert.equal(render("block_cards", "grid"), undefined);
  assert.equal(render("block_hero", "grid"), "native");
  assert.equal(render("block_cards", "flex"), "native");
  ui.cache.acf_version = "6.9";
  assert.equal(render("block_cards", "grid"), "native");
});

test("different edits, validation, nonces and contexts use ACF's own request", () => {
  for (const changes of [
    { block: "edited" },
    { query: { validate: true } },
    { context: "new" },
    { nonce: "new" },
    { post_id: 9 },
  ]) {
    const ui = editor(response);
    selectCards(ui);
    assert.equal(ui.transport(changes), undefined);
    assert.equal(ui.requests[0].signal.aborted, true);
  }
});

test("deselecting before ACF asks cancels the request and allows reselection", () => {
  const ui = editor(response);
  selectCards(ui);
  ui.unmount();
  assert.equal(ui.requests[0].signal.aborted, true);
  assert.equal(ui.transport(), undefined);
  ui.edit({ clientId: "cards", name: "acf/cards", attributes: {}, isSelected: true });
  assert.equal(ui.requests.length, 2);
});

test("a missing or mismatched form falls back to a single native fetch", async () => {
  for (const reply of [
    null,
    { success: false },
    { success: true, data: { clientId: "other", form: "wrong" } },
  ]) {
    const ui = editor(response, reply);
    selectCards(ui);
    assert.equal((await complete(ui.transport())).native, true);
    assert.equal(ui.fallback.length, 1);
    assert.equal(ui.transport(), undefined);
  }
});
