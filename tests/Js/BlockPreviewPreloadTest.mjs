import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../../js/block-preview-preload.js", import.meta.url), "utf8");

function editor(response) {
  const hooks = new Map();
  const add = (name, handler) => hooks.set(name, handler);
  const cache = { preloadedBlocks: { existing: { form: "native" } } };
  let opened = false;
  vm.runInNewContext(source, {
    window: { cloakwpBlockPreviews: Promise.resolve(response) },
    acf: {
      addAction: add,
      addFilter: add,
      get: (key) => cache[key],
      set: (key, value) => (cache[key] = value),
    },
    wp: {
      hooks: { addFilter: (key, name, handler) => add(key, handler) },
      element: {
        createElement: (component, props) => component(props),
        useState: () => [opened, (value) => (opened = value)],
        useEffect: (effect) => effect(),
        useMemo: (compute) => compute(),
      },
    },
  });
  return {
    cache,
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
