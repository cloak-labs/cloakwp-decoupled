/* global acf, wp, jQuery */
(() => {
  const { createElement, useEffect, useMemo, useState } = wp.element;
  const pendingForms = new Set();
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
    acf.set("preloadedBlocks", {
      ...response.data,
      ...acf.get("preloadedBlocks"),
    });
  });

  // ACF substitutes the real Gutenberg client ID for the saved block hash.
  acf.addFilter("blocks/preview/render", (html, preload) => {
    const id = html?.match?.(/data-cloakwp-deferred-form="([^"]+)"/)?.[1];
    if (id && /^[\w-]+$/.test(id)) {
      if (preload) pendingForms.add(id);
      else pendingForms.delete(id);
    }
    return html;
  });

  // ACF 6.8 measures and resizes the labels of each switch in turn, forcing
  // layout repeatedly. Its grid already gives both labels equal width.
  const deferredBlockIds = new Set();
  const toggle = acf.getFieldType?.("true_false")?.prototype;
  if (toggle?.render) {
    const grids = new WeakMap();
    const render = toggle.render;
    toggle.render = function (...args) {
      const form = this.$el[0]?.closest(".acf-block-fields");
      if (
        form &&
        deferredBlockIds.has(form.dataset.blockId) &&
        /^6\.8\./.test(acf.get("acf_version"))
      ) {
        if (!grids.has(form)) {
          const control = form.querySelector(".acf-switch");
          grids.set(form, control && getComputedStyle(control).display === "grid");
        }
        if (grids.get(form)) return;
      }
      return render.apply(this, args);
    };
  }

  // ACF debounces fetch-block for typing. On selection, start the form request
  // immediately and let ACF consume it through its normal response handler.
  const forms = new Map();
  function loadForm({ attributes, clientId, context }) {
    if (!jQuery.ajaxTransport || !acf.prepareForAjax) return;
    const { hasAcfError, ...block } = attributes;
    const data = acf.prepareForAjax({
      action: "acf/ajax/fetch-block",
      block: JSON.stringify(block),
      clientId,
      context: JSON.stringify(context),
      query: { form: true },
      cloakwp_deferred_form: 1,
    });
    const controller = new AbortController();
    const result = fetch(acf.get("ajaxurl"), {
      method: "POST",
      body: new URLSearchParams(jQuery.param(data)),
      signal: controller.signal,
    })
      .then((response) => (response.ok ? response.json() : null))
      .catch(() => null);
    const entry = { data, controller, result };
    forms.set(clientId, entry);
    return () => {
      if (forms.get(clientId) !== entry) return;
      forms.delete(clientId);
      controller.abort();
      pendingForms.add(clientId);
    };
  }

  jQuery.ajaxTransport?.("+json", (options, original) => {
    const request = original.data;
    if (
      request?.action !== "acf/ajax/fetch-block" ||
      request.cloakwp_preview_refresh ||
      options.url !== acf.get("ajaxurl") ||
      options.type !== "POST"
    )
      return;

    const id = request.clientId;
    const form = forms.get(id);
    if (!form) return;
    forms.delete(id);

    // Edits, validation and changes of context must always reach ACF.
    const query = request.query;
    if (
      query?.form !== true ||
      query.preview !== true ||
      query.validate !== false ||
      !["block", "context", "nonce", "post_id"].every((key) => request[key] === form.data[key])
    ) {
      form.controller.abort();
      return;
    }

    let cancelled = false;
    let fallback;
    return {
      send(_, complete) {
        form.result.then((response) => {
          if (cancelled) return;
          if (!response?.success || !response.data?.form || response.data.clientId !== id) {
            fallback = jQuery
              .ajax(original)
              .done((json) => complete(200, "OK", { json }))
              .fail((xhr) => complete(xhr.status, xhr.statusText));
            return;
          }

          // The preview filter maps this key to the exact mounted iframe HTML.
          deferredBlockIds.add("block_" + id);
          response.data.preview = '<div data-cloakwp-preview-key="block_' + id + '"></div>';
          complete(200, "OK", { json: response });
        });
      },
      abort() {
        cancelled = true;
        form.controller.abort();
        fallback?.abort();
      },
    };
  });

  wp.hooks.addFilter("editor.BlockEdit", "cloakwp/preview-forms", (BlockEdit) => {
    function Preview(props) {
      const { attributes, clientId, isSelected } = props;
      const [attempt, setAttempt] = useState(0);
      useEffect(() => {
        if (!isSelected || !pendingForms.delete(clientId)) return;
        setAttempt((previous) => previous + 1);
        return loadForm(props);
      }, [clientId, isSelected]);

      // ACF v3 fetches its full form when the selected block receives new
      // props. Change the reference once without writing to Gutenberg's store.
      const current = useMemo(
        () => (attempt ? { ...attributes } : attributes),
        [attributes, attempt],
      );
      return createElement(BlockEdit, { ...props, attributes: current });
    }

    return (props) => createElement(props.name.startsWith("acf/") ? Preview : BlockEdit, props);
  });
})();
