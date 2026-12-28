/**
 * What `read_guide` answers. The one place to connect the guide for agents (D-244):
 * once `agents/guide.ts` is here, this is `export { agentGuide as guideText } from "../agents/guide.js"`.
 */
const SHORT_GUIDE = `# Making a map in Karta

1. list_layers, then describe_layer for each layer that fits the question.
2. summarise_field and sample_features, to know the values before choosing colours or classes.
3. create_map with the layers, the lowest first. The map is private.
4. save_map with a \`style\` for each layer, a view, and a design if the page needs one.
5. check_map. Mend what it finds, and save again.
6. Give the person the map's address. Only a person makes a map public.

## A layer's style

\`{"layers": [...], "metadata": {"karta:legend": {...}}}\`. \`layers\` are MapLibre style layers with a unique \`id\`, a \`type\`, \`paint\` and \`layout\`, without \`source\` and \`source-layer\`. Fields are read with \`["get", "name"]\`, in the exact spelling of describe_layer.

\`{"layers": [{"id": "dots", "type": "circle", "paint": {"circle-radius": 5, "circle-color": ["match", ["get", "kind"], "park", "#2f855a", "#718096"]}}], "metadata": {"karta:legend": {"title": "Kind", "labels": {"value:park": "Parks", "other": "Other"}}}}\`

## A map's page

\`design\` is \`{"version": 1, "panels": [{"id": "side", "place": "dock-left", "blocks": [{"id": "title", "type": "title"}, {"id": "about", "type": "text"}, {"id": "legend", "type": "layers"}]}]}\`. Without a design, the page has a title, the layers and their legend. Other blocks: number, chart, filter, search, tools, scale, button, divider. A mistake is answered with the place and the reason.
`;

export const guideText = (): string => SHORT_GUIDE;
