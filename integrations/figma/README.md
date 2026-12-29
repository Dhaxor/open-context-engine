# Figma frame handoff

This development plugin exports a selected frame for Studio. The plugin has no network access and doesn't need a REST token.

1. In the Figma desktop app, create a development plugin and use its assigned ID. See [the plugin manifest](https://developers.figma.com/docs/plugins/manifest/).
2. Run `node integrations/figma/prepare.cjs <assigned-id> <new-directory>`. Import the generated manifest as a development plugin.
3. Select one frame and run **Trace · Export frame**. Review the rendered image and save the `.trace-frame` file. The plugin uses [exportAsync](https://developers.figma.com/docs/plugins/api/properties/nodes-exportasync/) to capture the selection.
4. In Trace Studio, open **Attach reference files**, then choose the file. Inspect the re-encoded image and measurements. Remove either one if unnecessary. Choose **Draft implementation** and edit the prompt. Confirm the displayed model destination before sending.

The file contains a PNG of visible content and approximate dimensions, solid fills, typography and layout values for up to 64 visible layers within five nesting levels. It excludes the file key, node IDs, layer names and hidden layers. Treat downloaded frames as private. Large frames need a smaller crop. Standard exported PNGs also work directly in Studio.
