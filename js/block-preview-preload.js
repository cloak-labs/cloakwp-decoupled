/* global acf, wp */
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
    const id = html?.match?.(/data-cloakwp-preview-key="block_([^"]+)"/)?.[1];
    if (id) {
      if (preload) pendingForms.add(id);
      else pendingForms.delete(id);
    }
    return html;
  });

  wp.hooks.addFilter("editor.BlockEdit", "cloakwp/preview-forms", (BlockEdit) => {
    function Preview(props) {
      const { attributes, clientId, isSelected } = props;
      const [opened, setOpened] = useState(false);
      useEffect(() => {
        if (isSelected && pendingForms.delete(clientId)) setOpened(true);
      }, [clientId, isSelected]);

      // ACF v3 fetches its full form when the selected block receives new
      // props. Change the reference once without writing to Gutenberg's store.
      const current = useMemo(
        () => (opened ? { ...attributes } : attributes),
        [attributes, opened],
      );
      return createElement(BlockEdit, { ...props, attributes: current });
    }

    return (props) =>
      createElement(props.name.startsWith("acf/") ? Preview : BlockEdit, props);
  });
})();
