/* global acf, wp, jQuery */
(() => {
  const saved = [];
  const pending = new Map();
  const forms = new Map();
  const locked = new Set();
  let fetching = false;

  // WordPress 7.1 can treat an absent section ID as selected when the
  // initial selection has no client ID either. This mounts unrelated pattern
  // controls before the real inspector. Preserve any existing selection.
  function initializeEmptySelection() {
    const editor = wp.data.select("core/block-editor");
    if (!editor?.isBlockSelected?.(undefined)) return;
    const start = editor.getSelectionStart?.();
    const end = editor.getSelectionEnd?.();
    if (!start || !end || Object.keys(start).length || Object.keys(end).length)
      return;
    wp.data
      .dispatch("core/block-editor")
      .resetSelection?.({ clientId: null }, { clientId: null });
  }

  initializeEmptySelection();

  // Once ACF has started fetching, leave its in-flight requests and edits alone.
  acf.addFilter("prepare_for_ajax", (data) => {
    if (data.action !== "acf/ajax/fetch-block") return data;
    fetching = true;
    const state = forms.get(data.clientId);
    if (
      !state?.serialized ||
      !state.form?.isConnected ||
      state.loading ||
      !data.query?.form ||
      !data.query.preview ||
      typeof data.block !== "string"
    ) {
      return data;
    }
    // ACF v3 requests a replacement form even on edits from this exact DOM.
    // Undo, remote edits and native recovery still need the server's form.
    try {
      if (JSON.stringify(JSON.parse(data.block).data) === state.serialized) {
        delete data.query.form;
        data.cloakwp_mounted_form = 1;
      }
    } catch {
      // Other integrations can send different request bodies.
    }
    return data;
  });

  // ACF reads these properties even when only preview and validation were
  // requested. Return the original slot and headings before its done handler.
  jQuery.ajaxPrefilter("json", (_, original, xhr) => {
    const data = original.data;
    if (!data?.cloakwp_mounted_form) return;
    const state = forms.get(data.clientId);
    xhr.done((result) => {
      if (result?.success && result.data && state) {
        result.data.form = formSlot(state.id);
        result.data.fields = state.fields;
      }
    });
  });

  function formSlot(id) {
    return '<div data-cloakwp-form="' + id + '"></div>';
  }

  acf.addAction("prepare", async () => {
    const response = await window.cloakwpBlockPreviews;
    delete window.cloakwpBlockPreviews;
    if (!response?.success || fetching) return;
    for (const [hash, entry] of Object.entries(response.data)) {
      if (entry.form || !entry.html?.includes("data-cloakwp-deferred-form"))
        continue;
      const index =
        saved.push({
          hash,
          fields: entry.fields,
          rowsModule: entry.rowsModule,
        }) - 1;
      // ACF replaces the hash with Gutenberg's client ID. Keep a separate
      // index so the server can reload the exact saved block on selection.
      entry.html = entry.html.replace(
        "data-cloakwp-deferred-form=",
        'data-cloakwp-index="' + index + '" data-cloakwp-deferred-form=',
      );
      entry.form = formSlot(hash);
    }
    if (saved.length) acf.serialize = serializeForm;
    acf.set("preloadedBlocks", {
      ...response.data,
      ...acf.get("preloadedBlocks"),
    });
  });

  acf.addFilter("blocks/preview/render", (html, preload) => {
    const match = html?.match?.(
      /data-cloakwp-index="(\d+)" data-cloakwp-deferred-form="([\w-]+)"/,
    );
    if (match && preload && !forms.has(match[2])) {
      const [, index, id] = match;
      const attributes = wp.data
        .select("core/block-editor")
        .getBlockAttributes(id);
      pending.set(id, { ...saved[index], data: attributes?.data });
    }
    return html;
  });

  // ACF observes the entire panel. While it contains only the first section,
  // queue changes instead of letting a partial object replace the saved rows.
  const serialize = acf.serialize;
  function serializeForm($el, prefix, ...args) {
    const state = forms.get(prefix?.match?.(/^acf-block_(.+)$/)?.[1]);
    if (state?.loading) {
      hold(state);
      return false;
    }
    const data = serialize.call(this, $el, prefix, ...args);
    // Initializing widgets fires the same observer as an edit. Avoid the
    // second full fetch when ACF has only normalized the field names.
    if (state) {
      const serialized = JSON.stringify(data);
      if (serialized === state.initial) return false;
      delete state.initial;
      state.serialized = serialized;
    }
    return data;
  }

  function hold(state) {
    if (state.edited) return;
    state.edited = true;
    locked.add(state.id);
    const editor = wp.data.dispatch("core/editor");
    editor.lockPostSaving("acf-block_" + state.id);
    editor.lockPostAutosaving("acf-block_" + state.id);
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

  // A frame followed by a new task lets the browser paint the first controls
  // before initializing widgets. A background tab can stop delivering frames.
  function paintFirstSection() {
    return new Promise((resolve) => {
      const timeout = setTimeout(resolve, 50);
      requestAnimationFrame(() => {
        clearTimeout(timeout);
        setTimeout(resolve, 0);
      });
    });
  }

  // A proxy can coalesce records or split a UTF-8 character between chunks.
  async function readForm(response, deliver, yieldForInput = false) {
    const reader = response.body
      .pipeThrough(new TextDecoderStream())
      .getReader();
    let text = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) throw new Error("Incomplete block form");
        const parts = (text + value).split("\n");
        text = parts.pop();
        for (const line of parts) {
          const part = JSON.parse(line);
          if (typeof part.html !== "string")
            throw new Error("Missing block fields");
          deliver(part);
          if (!part.next) return;
          if (yieldForInput && document.visibilityState === "visible")
            await paintFirstSection();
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
    if (slot.isConnected && form.parentNode !== slot)
      slot.replaceChildren(form);
    for (const { html, next } of parts.splice(0)) {
      if (!form.childNodes.length) {
        form.innerHTML = html;
        state.next = next;
        form.setAttribute("aria-busy", String(Boolean(next)));
        acf.doAction("remount", jQuery(slot));
      } else {
        const parent =
          form.querySelector(
            ":scope > .acf-accordion .acf-accordion-content .acf-fields",
          ) || form;
        const rest = document.createElement("div");
        rest.className = "acf-fields";
        rest.innerHTML = html;
        parent.appendChild(rest);
        acf.doAction("append", jQuery(rest));
      }
      if (!next) {
        state.rows?.mountRows(form, state.original, (key, row) =>
          rowFields(state, key, row),
        );
        finish(state);
      }
    }
  }

  const visibleGroup = "[data-cloakwp-deferred-group]:not(.acf-hidden)";

  function finish(state) {
    const { id, form } = state;
    if (form.querySelector(visibleGroup)) return loadGroups(state);
    form.removeAttribute("aria-busy");
    state.loading = false;
    if (state.edited) {
      state.edited = false;
      // ACF rebinds its input listeners in a mutation observer.
      queueMicrotask(() => {
        form
          .querySelector("input,textarea,select")
          ?.dispatchEvent(new Event("input", { bubbles: true }));
        if (!state.loading) release(id);
      });
    } else {
      state.initial = JSON.stringify(
        serialize.call(acf, jQuery(form), "acf-block_" + id),
      );
    }
  }

  async function nativeForm(id, original) {
    const { hasAcfError, ...block } = wp.data
      .select("core/block-editor")
      .getBlockAttributes(id);
    if (original) block.data = original;
    const response = await request({
      action: "acf/ajax/fetch-block",
      block: JSON.stringify(block),
      clientId: id,
      query: { form: true },
    });
    const { data } = await response.json();
    if (!data?.form || data.clientId !== id)
      throw new Error("Missing native form");
    const template = document.createElement("template");
    template.innerHTML = data.form;
    const fields = template.content.querySelector(
      ".acf-block-fields, .acf-empty-block-fields",
    );
    if (!fields) throw new Error("Missing native fields");
    return fields;
  }

  async function rowFields(state, repeater, row) {
    try {
      const response = await request({ ...state.request, repeater, row });
      const result = await response.json();
      if (!result.success || typeof result.data !== "string")
        throw new Error("Missing repeater row");
      const body = document.createElement("tbody");
      body.innerHTML = result.data;
      if (body.firstElementChild?.dataset.id !== row)
        throw new Error("Unexpected row");
      return body.firstElementChild;
    } catch {
      // The saved hash can change after a save. The original row IDs refer
      // to the opening snapshot, even when the editor has since sorted rows.
      const fields = await nativeForm(state.id, state.original);
      const field = fields.querySelector(
        '[data-key="' + CSS.escape(repeater) + '"]',
      );
      return field?.querySelector(
        '.acf-row[data-id="' + CSS.escape(row) + '"]',
      );
    }
  }

  async function nativeFields(state) {
    const { id, next } = state;
    const fields = await nativeForm(id);
    // Keep inputs the editor has already changed if the stream was interrupted.
    if (next) {
      while (fields.firstElementChild?.dataset.key !== next) {
        if (!fields.firstElementChild)
          throw new Error("Block definition changed");
        fields.firstElementChild.remove();
      }
    }
    state.parts = [{ html: fields.innerHTML }];
    mount(state);
  }

  // Let ACF decide visibility. A single selection can reveal several groups.
  function groupState(field) {
    const node = field.$el[0];
    if (!node.dataset.cloakwpDeferredGroup) return;
    const form = node.closest(".acf-block-fields");
    const state = forms.get(form?.dataset.blockId?.replace(/^block_/, ""));
    return state?.form === form ? state : undefined;
  }

  acf.addAction("show_field", (field) => {
    const state = groupState(field);
    if (!state || state.loading) return;
    state.loading = true;
    hold(state);
    queueMicrotask(() => finish(state));
  });

  // Switching away from a failed group must not leave the post locked.
  acf.addAction("hide_field", (field) => {
    const state = groupState(field);
    if (state?.retryGroup) queueMicrotask(() => state.retryGroup?.());
  });

  async function groupFields(state, groups) {
    try {
      const response = await request({ ...state.request, groups });
      const template = document.createElement("template");
      await readForm(response, ({ html }) => {
        template.innerHTML = html;
      });
      return template.content;
    } catch {
      // The post may have been saved since this form opened.
      return nativeForm(state.id);
    }
  }

  async function loadGroups(state) {
    const { form } = state;
    const groups = [...form.querySelectorAll(visibleGroup)];
    form.setAttribute("aria-busy", "true");
    for (const group of groups) {
      group.querySelector(":scope > .acf-input").innerHTML =
        '<span class="spinner is-active"></span>';
    }
    try {
      const fields = await groupFields(
        state,
        groups.map((group) => group.dataset.key),
      );
      for (const group of groups) {
        if (!group.matches(visibleGroup)) continue;
        const source = [...fields.children].find(
          (el) => el.dataset.key === group.dataset.key,
        );
        const controls = source?.querySelector(":scope > .acf-input");
        if (!controls) throw new Error("Missing conditional group");
        // Retain the original wrapper and ACF's conditional listeners.
        const slot = group.querySelector(":scope > .acf-input");
        slot.replaceChildren(...controls.childNodes);
        delete group.dataset.cloakwpDeferredGroup;
        acf.doAction("append", jQuery(slot));
      }
    } catch {
      if (form.querySelector(visibleGroup)) {
        state.retryGroup = retryNotice(state, () => finish(state));
        return;
      }
    }
    finish(state);
  }

  function retryNotice(state, retry) {
    const notices = wp.data.dispatch("core/notices");
    const id = "cloakwp-form-" + state.id;
    const onClick = () => {
      delete state.retryGroup;
      notices.removeNotice(id);
      retry();
    };
    notices.createErrorNotice(
      acf.__("Could not load block fields. Please try again."),
      {
        id,
        isDismissible: false,
        actions: [{ label: acf.__("Retry"), onClick }],
      },
    );
    return onClick;
  }

  async function recover(state) {
    try {
      await nativeFields(state);
    } catch {
      retryNotice(state, () => recover(state));
    }
  }

  async function load(id, source) {
    const attributes = wp.data
      .select("core/block-editor")
      .getBlockAttributes(id);
    if (!attributes) return;
    pending.delete(id);
    const state = {
      id,
      loading: true,
      parts: [],
      fields: source.fields,
      request: {
        action: "cloakwp_block_form",
        saved: source.hash,
        clientId: id,
        block_name: attributes.name,
        defer_groups: 1,
      },
    };
    forms.set(id, state);
    if (source.data !== attributes.data || !window.TextDecoderStream)
      return recover(state);
    try {
      // Start the optional widget helpers alongside the first form request.
      // Module loading is shared across all selections in this editor.
      const url = acf.get("cloakwpConditionalFields");
      const rowsUrl = source.rowsModule;
      if (rowsUrl) state.request.defer_rows = 1;
      const [response, rows] = await Promise.all([
        request(state.request),
        rowsUrl && import(rowsUrl),
        url && import(url).catch(() => undefined),
      ]);
      state.rows = rows;
      state.original = source.data;
      await readForm(
        response,
        (part) => {
          if (
            wp.data.select("core/block-editor").getBlockAttributes(id)?.data !==
            source.data
          )
            throw new Error("Block changed during selection");
          state.parts.push(part);
          mount(state);
        },
        Boolean(rows),
      );
    } catch {
      await recover(state);
    }
  }

  wp.data.subscribe(() => {
    if (!pending.size && !locked.size) return;
    const editor = wp.data.select("core/block-editor");
    for (const id of locked) {
      if (!editor.getBlockAttributes(id)) {
        release(id);
        wp.data.dispatch("core/notices").removeNotice("cloakwp-form-" + id);
      }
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
      if (state.form && state.form.parentNode !== slot)
        slot.replaceChildren(state.form);
      mount(state);
    },
    1,
  );
})();
