/* global acf, wp, jQuery */
(() => {
  const saved = [];
  const pending = new Map();
  const forms = new Map();
  const locked = new Set();
  let fetching = false;

  // Once ACF has started fetching, leave its in-flight requests and edits alone.
  acf.addFilter("prepare_for_ajax", (data) => {
    if (data.action === "acf/ajax/fetch-block") fetching = true;
    return data;
  });
  acf.addAction("prepare", async () => {
    const response = await window.cloakwpBlockPreviews;
    delete window.cloakwpBlockPreviews;
    if (!response?.success || fetching) return;
    for (const [hash, entry] of Object.entries(response.data)) {
      if (entry.form || !entry.html?.includes("data-cloakwp-deferred-form")) continue;
      const index = saved.push(hash) - 1;
      // ACF replaces the hash with Gutenberg's client ID. Keep a separate
      // index so the server can reload the exact saved block on selection.
      entry.html = entry.html.replace(
        "data-cloakwp-deferred-form=",
        'data-cloakwp-index="' + index + '" data-cloakwp-deferred-form=',
      );
      entry.form = '<div data-cloakwp-form="' + hash + '"></div>';
    }
    if (saved.length) {
      acf.serialize = serializeForm;
      useGridSwitches();
    }
    acf.set("preloadedBlocks", {
      ...response.data,
      ...acf.get("preloadedBlocks"),
    });
  });

  // ACF 6.8 measures and resizes the labels of each switch in turn, forcing
  // layout repeatedly. Its grid already gives both labels equal width.
  function useGridSwitches() {
    const toggle = acf.getFieldType?.("true_false")?.prototype;
    if (toggle?.render) {
      const grids = new WeakMap();
      const render = toggle.render;
      toggle.render = function (...args) {
        const form = this.$el[0]?.closest(".acf-block-fields");
        if (form && form.closest("[data-cloakwp-form]") && /^6\.8\./.test(acf.get("acf_version"))) {
          if (!grids.has(form)) {
            const control = form.querySelector(".acf-switch");
            grids.set(form, control && getComputedStyle(control).display === "grid");
          }
          if (grids.get(form)) return;
        }
        return render.apply(this, args);
      };
    }
  }

  acf.addFilter("blocks/preview/render", (html, preload) => {
    const match = html?.match?.(/data-cloakwp-index="(\d+)" data-cloakwp-deferred-form="([\w-]+)"/);
    if (match && preload && !forms.has(match[2])) {
      const [, index, id] = match;
      const attributes = wp.data.select("core/block-editor").getBlockAttributes(id);
      pending.set(id, { hash: saved[index], data: attributes?.data });
    }
    return html;
  });

  // ACF observes the entire panel. While it contains only the first section,
  // queue changes instead of letting a partial object replace the saved rows.
  const serialize = acf.serialize;
  function serializeForm($el, prefix, ...args) {
    const state = forms.get(prefix?.match?.(/^acf-block_(.+)$/)?.[1]);
    if (state?.loading) {
      if (!state.edited) {
        state.edited = true;
        locked.add(state.id);
        const editor = wp.data.dispatch("core/editor");
        editor.lockPostSaving(prefix);
        editor.lockPostAutosaving(prefix);
      }
      return false;
    }
    const data = serialize.call(this, $el, prefix, ...args);
    // Initializing widgets fires the same observer as an edit. Avoid the
    // second full fetch when ACF has only normalized the field names.
    if (state?.initial) {
      if (JSON.stringify(data) === state.initial) return false;
      delete state.initial;
    }
    return data;
  }

  function release(id) {
    if (!locked.delete(id)) return;
    const editor = wp.data.dispatch("core/editor");
    editor.unlockPostAutosaving("acf-block_" + id);
    editor.unlockPostSaving("acf-block_" + id);
  }

  async function request(data) {
    const response = await fetch(acf.get("ajaxurl"), {
      method: "POST",
      body: new URLSearchParams(jQuery.param(acf.prepareForAjax(data))),
    });
    if (!response.ok) throw new Error("Form unavailable");
    return response;
  }

  // A proxy can coalesce records or split a UTF-8 character between chunks.
  async function readForm(response, deliver) {
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) throw new Error("Incomplete block form");
        const parts = (text + value).split("\n");
        text = parts.pop();
        for (const line of parts) {
          const part = JSON.parse(line);
          if (typeof part.html !== "string") throw new Error("Missing block fields");
          deliver(part);
          if (!part.next) return;
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  // Move the same controls if the expanded editor opens mid-request.
  function mount(state) {
    const { id, slot, parts } = state;
    if (!slot?.isConnected && !state.form) return;
    if (!parts.length) return;
    if (!state.form) {
      const form = document.createElement("div");
      form.dataset.blockId = "block_" + id;
      form.className = "acf-block-fields acf-fields";
      state.form = form;
    }
    const { form } = state;
    if (slot.isConnected && form.parentNode !== slot) slot.replaceChildren(form);
    for (const { html, next } of parts.splice(0)) {
      if (!form.childNodes.length) {
        form.innerHTML = html;
        state.next = next;
        form.setAttribute("aria-busy", String(Boolean(next)));
        acf.doAction("remount", jQuery(slot));
      } else {
        const parent =
          form.querySelector(":scope > .acf-accordion .acf-accordion-content .acf-fields") || form;
        const rest = document.createElement("div");
        rest.className = "acf-fields";
        rest.innerHTML = html;
        parent.appendChild(rest);
        acf.doAction("append", jQuery(rest));
      }
      if (next) continue;
      form.removeAttribute("aria-busy");
      state.loading = false;
      const prefix = "acf-block_" + id;
      if (state.edited) {
        // ACF rebinds its input listeners in a mutation observer.
        queueMicrotask(() => {
          form
            .querySelector("input,textarea,select")
            ?.dispatchEvent(new Event("input", { bubbles: true }));
          release(id);
        });
      } else {
        state.initial = JSON.stringify(serialize.call(acf, jQuery(form), prefix));
      }
    }
  }

  async function nativeFields(state) {
    const { id, next } = state;
    const { hasAcfError, ...block } = wp.data.select("core/block-editor").getBlockAttributes(id);
    const response = await request({
      action: "acf/ajax/fetch-block",
      block: JSON.stringify(block),
      clientId: id,
      query: { form: true },
    });
    const { data } = await response.json();
    if (!data?.form || data.clientId !== id) throw new Error("Missing native form");
    const template = document.createElement("template");
    template.innerHTML = data.form;
    const fields = template.content.querySelector(".acf-block-fields, .acf-empty-block-fields");
    if (!fields) throw new Error("Missing native fields");
    // Keep inputs the editor has already changed if the stream was interrupted.
    if (next) {
      while (fields.firstElementChild?.dataset.key !== next) {
        if (!fields.firstElementChild) throw new Error("Block definition changed");
        fields.firstElementChild.remove();
      }
    }
    state.parts = [{ html: fields.innerHTML }];
    mount(state);
  }

  async function recover(state) {
    const notices = wp.data.dispatch("core/notices");
    const id = "cloakwp-form-" + state.id;
    try {
      await nativeFields(state);
      notices.removeNotice(id);
    } catch {
      notices.createErrorNotice(acf.__("Could not load block fields. Please try again."), {
        id,
        actions: [{ label: acf.__("Retry"), onClick: () => recover(state) }],
      });
    }
  }

  async function load(id, source) {
    const attributes = wp.data.select("core/block-editor").getBlockAttributes(id);
    if (!attributes) return;
    pending.delete(id);
    const state = { id, loading: true, parts: [] };
    forms.set(id, state);
    if (source.data !== attributes.data || !window.TextDecoderStream) return recover(state);
    try {
      const response = await request({
        action: "cloakwp_block_form",
        saved: source.hash,
        clientId: id,
        block_name: attributes.name,
      });
      await readForm(response, (part) => {
        if (wp.data.select("core/block-editor").getBlockAttributes(id)?.data !== source.data)
          throw new Error("Block changed during selection");
        state.parts.push(part);
        mount(state);
      });
    } catch {
      await recover(state);
    }
  }

  wp.data.subscribe(() => {
    if (!pending.size && !locked.size) return;
    const editor = wp.data.select("core/block-editor");
    for (const id of locked) {
      if (!editor.getBlockAttributes(id)) release(id);
    }
    const id = editor.getSelectedBlockClientId();
    if (pending.has(id)) load(id, pending.get(id));
  }, "core/block-editor");

  acf.addAction(
    "remount",
    ($panel) => {
      const slot = $panel[0]?.querySelector("[data-cloakwp-form]");
      if (!slot) return;
      const id = slot.dataset.cloakwpForm;
      if (pending.has(id)) load(id, pending.get(id));
      const state = forms.get(id);
      if (!state || state.slot === slot) return;
      state.slot = slot;
      if (state.form && state.form.parentNode !== slot) slot.replaceChildren(state.form);
      mount(state);
    },
    1,
  );
})();
