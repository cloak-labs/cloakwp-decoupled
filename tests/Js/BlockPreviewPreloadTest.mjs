import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import vm from "node:vm";

const source = readFileSync(
  new URL("../../js/block-preview-preload.js", import.meta.url),
  "utf8",
);

function editor(response, serve, selection = {}) {
  const hooks = new Map();
  const add = (name, handler) => hooks.set(name, handler);
  const cache = {
    preloadedBlocks: { existing: { form: "native" } },
    ajaxurl: "/wp-admin/admin-ajax.php",
    acf_version: "6.8.10",
  };
  const requests = [];
  const templates = [];
  let attributes = { name: "acf/cards", data: { title: "saved" } };
  const locks = new Set();
  let selected;
  let notify;
  let edits = { field_title: "saved" };
  const editor = {
    ...selection,
    getBlockAttributes: () => attributes,
    getSelectedBlockClientId: () => selected,
    lockPostSaving: (key) => locks.add(key),
    unlockPostSaving: (key) => locks.delete(key),
    lockPostAutosaving: (key) => locks.add("auto-" + key),
    unlockPostAutosaving: (key) => locks.delete("auto-" + key),
    removeNotice() {},
  };
  const acf = {
    prepareForAjax: (data) => ({ ...data, nonce: "nonce", post_id: 7 }),
    addAction: add,
    addFilter: add,
    doAction: (name) => actions.push(name),
    get: (key) => cache[key],
    set: (key, value) => (cache[key] = value),
    serialize: () => edits,
  };
  const actions = [];
  const form = {
    isConnected: true,
    dataset: {},
    childNodes: [],
    setAttribute() {},
    removeAttribute() {},
    set innerHTML(value) {
      this.childNodes.push(value);
    },
    appendChild(node) {
      this.childNodes.push(node.innerHTML);
    },
    querySelector: (selector) =>
      selector.startsWith("input")
        ? { dispatchEvent: () => actions.push("edit") }
        : null,
  };
  const slot = {
    isConnected: true,
    dataset: { cloakwpForm: "live" },
    replaceChildren(node) {
      node.parentNode = this;
    },
  };
  const jQuery = (el) => el;
  jQuery.ajaxPrefilter = add;
  jQuery.param = (data) => new URLSearchParams(data).toString();
  vm.runInNewContext(source, {
    window: {
      cloakwpBlockPreviews: Promise.resolve(response),
      TextDecoderStream,
    },
    document: {
      createElement(tag) {
        if (tag === "template")
          return {
            content: templates.shift() || {
              querySelector: () => ({ innerHTML: "native" }),
            },
          };
        return form.childNodes.length ? {} : form;
      },
    },
    TextDecoderStream,
    URLSearchParams,
    queueMicrotask,
    Event,
    acf,
    jQuery,
    async fetch(url, { body }) {
      assert.equal(url, cache.ajaxurl);
      requests.push(Object.fromEntries(body));
      return serve(requests.length);
    },
    wp: {
      data: {
        select: () => editor,
        dispatch: () => editor,
        subscribe: (fn) => {
          notify = fn;
        },
      },
    },
  });
  return {
    acf,
    cache,
    requests,
    hooks,
    templates,
    attributes,
    locks,
    actions,
    form,
    prepare: hooks.get("prepare"),
    request: hooks.get("prepare_for_ajax"),
    preview: hooks.get("blocks/preview/render"),
    remove() {
      attributes = null;
      notify();
    },
    select(id) {
      selected = id;
      notify();
    },
    mount() {
      hooks.get("remount")([{ querySelector: () => slot }]);
    },
    edit() {
      edits = { field_title: "changed" };
      return acf.serialize(null, "acf-block_live");
    },
  };
}

const response = {
  success: true,
  data: { existing: {}, saved: { html: "saved", form: "" } },
};

test("an uninitialized selection cannot select every missing section ID", () => {
  const resets = [];
  const selection = {
    getSelectionStart: () => ({}),
    getSelectionEnd: () => ({}),
    isBlockSelected: (id) => id === undefined,
    resetSelection: (start, end) => resets.push([{ ...start }, { ...end }]),
  };
  const { requests } = editor(response, null, selection);
  assert.deepEqual(resets, [[{ clientId: null }, { clientId: null }]]);
  assert.deepEqual(requests, []);

  for (const override of [
    { isBlockSelected: () => false },
    { getSelectionStart: () => ({ clientId: "saved" }) },
    { getSelectionEnd: () => ({ clientId: "second" }) },
    { getSelectionStart: () => ({ offset: 0 }) },
    { getSelectionEnd: () => null },
    { resetSelection: undefined },
  ]) {
    editor(response, null, { ...selection, ...override });
  }
  assert.equal(resets.length, 1);
});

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

async function deferred(serve) {
  const ui = editor(
    {
      success: true,
      data: {
        saved: {
          html: '<iframe data-cloakwp-deferred-form="saved"></iframe>',
          form: "",
          fields: [{ name: "layout" }],
        },
        hero: { html: "hero", form: "ready" },
      },
    },
    serve,
  );
  await ui.prepare();
  const blocks = ui.cache.preloadedBlocks;
  assert.equal(blocks.hero.form, "ready");
  ui.preview(blocks.saved.html.replaceAll("saved", "live"), true);
  ui.select("hero");
  assert.equal(ui.requests.length, 0);
  return ui;
}

test("selection fetches only the saved instance and ignores duplicate selection and widget initialization", async () => {
  const ui = await deferred(
    () =>
      new Response(
        '{"html":"one","next":"rows"}\n{"html":"two","next":null}\n',
      ),
  );
  ui.select("live");
  ui.select("live");
  await setImmediate();
  ui.mount();
  assert.deepEqual(ui.requests, [
    {
      action: "cloakwp_block_form",
      clientId: "live",
      saved: "saved",
      block_name: "acf/cards",
      defer_groups: "1",
      nonce: "nonce",
      post_id: "7",
    },
  ]);
  assert.deepEqual(ui.form.childNodes, ["one", "two"]);
  assert.equal(ui.acf.serialize(null, "acf-block_live"), false);
  assert.deepEqual(ui.acf.serialize(null, "acf-block_other"), {
    field_title: "saved",
  });
  assert.deepEqual(ui.edit(), { field_title: "changed" });
});

test("an edit during a split UTF-8 response waits for all controls before saving", async () => {
  let stream;
  const ui = await deferred(
    () =>
      new Response(
        new ReadableStream({
          start(c) {
            stream = c;
          },
        }),
      ),
  );
  ui.select("live");
  ui.mount();
  const bytes = new TextEncoder().encode('{"html":"café","next":"rows"}\n');
  stream.enqueue(bytes.slice(0, 13));
  stream.enqueue(bytes.slice(13));
  await setImmediate();
  assert.deepEqual(ui.form.childNodes, ["café"]);
  assert.equal(ui.edit(), false);
  assert.equal(ui.locks.size, 2);
  stream.enqueue(new TextEncoder().encode('{"html":"rows","next":null}\n'));
  stream.close();
  await setImmediate();
  assert.deepEqual(ui.form.childNodes, ["café", "rows"]);
  assert.deepEqual(ui.actions, ["remount", "append", "edit"]);
  assert.equal(ui.locks.size, 0);
});

test("missing, stale or interrupted responses use the current attributes through ACF", async () => {
  for (const failure of [
    new Response("", { status: 409 }),
    new Response("incomplete"),
  ]) {
    const ui = await deferred((n) =>
      n === 1
        ? failure
        : Response.json({ data: { form: "native", clientId: "live" } }),
    );
    ui.select("live");
    ui.mount();
    await setImmediate();
    assert.equal(ui.requests[1].action, "acf/ajax/fetch-block");
    assert.deepEqual(JSON.parse(ui.requests[1].block), ui.attributes);
    assert.deepEqual(ui.form.childNodes, ["native"]);
  }
});

test("unsaved data never uses the saved form", async () => {
  const ui = await deferred(() =>
    Response.json({ data: { form: "native", clientId: "live" } }),
  );
  ui.attributes.data = { title: "unsaved" };
  ui.select("live");
  ui.mount();
  await setImmediate();
  assert.equal(ui.requests.length, 1);
  assert.equal(ui.requests[0].action, "acf/ajax/fetch-block");
  assert.deepEqual(JSON.parse(ui.requests[0].block).data, ui.attributes.data);
});

test("removing a partially edited block releases both editor locks", async () => {
  const ui = await deferred(() => new Promise(() => {}));
  ui.select("live");
  assert.equal(ui.edit(), false);
  assert.equal(ui.locks.size, 2);
  ui.remove();
  assert.equal(ui.locks.size, 0);
});

test("reuse the live form only for matching edits and preserve the validation result", async () => {
  const ui = await deferred(() => new Response('{"html":"one","next":null}\n'));
  ui.select("live");
  ui.mount();
  await setImmediate();
  const edited = ui.edit();
  const fetchBlock = (data) =>
    ui.request({
      action: "acf/ajax/fetch-block",
      clientId: "live",
      block: JSON.stringify({ data }),
      query: { preview: true, validate: true, form: true },
    });
  const data = fetchBlock(edited);
  assert.equal(data.cloakwp_mounted_form, 1);
  assert.deepEqual(data.query, { preview: true, validate: true });
  const result = { success: true, data: { validation: { valid: false } } };
  ui.hooks.get("json")({}, { data }, { done: (callback) => callback(result) });
  assert.equal(result.data.form, '<div data-cloakwp-form="live"></div>');
  assert.equal(result.data.fields[0].name, "layout");
  assert.equal(result.data.validation.valid, false);
  assert.equal(fetchBlock({ field_title: "undo" }).query.form, true);
  ui.form.isConnected = false;
  assert.equal(fetchBlock(edited).query.form, true);
});

test("groups revealed together share one fetch, keep the original wrapper and block partial saves", async () => {
  let deliver;
  const ui = await deferred((n) =>
    n === 1
      ? new Response('{"html":"first","next":null}\n')
      : new Promise((resolve) => {
          deliver = resolve;
        }),
  );
  ui.select("live");
  ui.mount();
  await setImmediate();

  const groups = ["field_map", "field_zoom"].map((key) => {
    const slot = {
      replaceChildren(value) {
        this.control = value;
      },
    };
    return {
      dataset: { key, cloakwpDeferredGroup: "1" },
      closest: () => ui.form,
      matches() {
        return Boolean(this.dataset.cloakwpDeferredGroup);
      },
      querySelector: () => slot,
    };
  });
  ui.form.querySelector = (selector) =>
    selector.startsWith("[data-")
      ? groups.find((group) => group.matches())
      : { dispatchEvent() {} };
  ui.form.querySelectorAll = () => groups.filter((group) => group.matches());
  ui.templates.push({
    children: groups.map(({ dataset }) => ({
      dataset: { key: dataset.key },
      querySelector: () => ({ childNodes: [dataset.key] }),
    })),
  });
  function show() {
    for (const group of groups) ui.hooks.get("show_field")({ $el: [group] });
  }
  show();
  await setImmediate();
  assert.equal(ui.requests[1].groups, "field_map,field_zoom");
  assert.equal(ui.locks.size, 2);
  assert.equal(ui.edit(), false);
  deliver(new Response('{"html":"groups","next":null}\n'));
  await setImmediate();
  assert.equal(ui.locks.size, 0);
  assert.deepEqual(
    groups.map((group) => group.querySelector().control),
    ["field_map", "field_zoom"],
  );
  show();
  await setImmediate();
  assert.equal(ui.requests.length, 2);
  assert.deepEqual(ui.actions, ["remount", "append", "append"]);
});
